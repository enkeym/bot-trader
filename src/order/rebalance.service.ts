import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { AuditService } from '../audit/audit.service';
import { FuturesExecutionMode } from '../config/env.validation';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  botState,
  futuresPosition,
  rebalanceLog,
  strategyEquityDaily,
} from '../drizzle/schema';
import type { FuturesPositionRow } from '../drizzle/schema';
import { CapitalService } from '../capital/capital.service';
import { OrderIntentService } from './order-intent.service';
import {
  MexcFuturesService,
  type ContractDetail,
  type FuturesPositionInfo,
} from '../mexc/mexc-futures.service';
import { CrashFilterService } from '../strategy/crash-filter.service';
import { MomentumSignalService } from '../strategy/momentum-signal.service';
import {
  PortfolioService,
  type TargetLeg,
} from '../strategy/portfolio.service';

/** Один ордер плана ребаланса (объём уже в контрактах биржи). */
export interface OrderPlan {
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'close';
  contracts: number;
}

/** Нога, которую пришлось выбросить, и почему — для аудита нейтральности. */
export interface SkippedLeg {
  symbol: string;
  reason: 'no_detail' | 'no_price' | 'below_min_vol';
}

export interface RebalanceDiff {
  plans: OrderPlan[];
  skipped: SkippedLeg[];
}

export interface RebalanceOutcome {
  executed: boolean;
  reason?: string;
  plans: OrderPlan[];
  targetLongs: string[];
  targetShorts: string[];
  grossUsdt: number;
  inMarket: boolean;
}

export interface EquityUpdateOutcome {
  equityUsdt: number | null;
  exposureMult: number;
  inMarket: boolean;
  /** Фильтр переключился в кэш на этом тике → позиции закрыты (HR-4). */
  flippedToCash: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Провайдер в OrderIntent — отделяет фьючерсные интенты от спотовых. */
const PROVIDER = 'mexc_futures';
/** Пауза между публичными запросами: 27 символов подряд ловят code 510. */
const PUBLIC_REQUEST_GAP_MS = 120;
/** Спеки контракта меняются крайне редко — держим сутки. */
const DETAIL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface MomentumConfig {
  universe: string[];
  lookbackDays: number;
  quantile: number;
  rebalanceDays: number;
  equityMaDays: number;
  filterFloor: number;
  grossExposure: number;
  maxLeverage: number;
  takerFeePercent: number;
  minLegNotionalUsdt: number;
}

/**
 * Оркестратор портфеля (IO). Чистая логика — в `MomentumSignalService`,
 * `PortfolioService`, `CrashFilterService`; здесь только сбор данных,
 * исполнение и запись состояния.
 *
 * Два входа снаружи:
 * - `executeRebalance()` — раз в `MOM_REBALANCE_DAYS`: строит целевой портфель и
 *   приводит к нему текущие позиции минимальным набором ордеров.
 * - `dailyEquityUpdate()` — каждый день: пишет точку кривой эквити и
 *   пересчитывает crash-фильтр. Если фильтр ушёл в кэш — закрывает всё сразу,
 *   не дожидаясь дня ребаланса (HR-4: выход никогда не за гейтом входа).
 */
@Injectable()
export class RebalanceService {
  private readonly log = new Logger(RebalanceService.name);
  private readonly detailCache = new Map<
    string,
    { detail: ContractDetail; at: number }
  >();

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly audit: AuditService,
    private readonly futures: MexcFuturesService,
    private readonly capital: CapitalService,
    private readonly orderIntents: OrderIntentService,
    private readonly signal: MomentumSignalService,
    private readonly portfolio: PortfolioService,
    private readonly crashFilter: CrashFilterService,
  ) {}

  // --------------------------------------------------------------------
  // Чистая часть: diff текущих позиций и целевого портфеля
  // --------------------------------------------------------------------

  /**
   * Минимальный набор ордеров, приводящий `current` к `target`. Порядок важен:
   * сначала закрытия, потом открытия — иначе на счёте с полной загрузкой маржи
   * биржа отклонит открытие ноги, место под которую освобождает закрытие.
   *
   * Нога, для которой нет спек контракта/цены или чей объём ниже `minVol`,
   * не отправляется вовсе и попадает в `skipped`: молча слать битый ордер хуже,
   * чем осознанно потерять ногу (но нейтральность при этом страдает — поэтому
   * пропуск и аудируется).
   */
  diff(
    current: FuturesPositionInfo[],
    target: TargetLeg[],
    details: Map<string, ContractDetail>,
    markPrices: Map<string, number>,
  ): RebalanceDiff {
    const closes: OrderPlan[] = [];
    const opens: OrderPlan[] = [];
    const skipped: SkippedLeg[] = [];

    const currentBySymbol = new Map(current.map((p) => [p.symbol, p]));
    const targetBySymbol = new Map<string, TargetLeg>();
    for (const leg of target) targetBySymbol.set(leg.symbol, leg);

    // 1. Символы, которых в цели больше нет (или сменилась сторона) — закрыть.
    for (const pos of current) {
      const leg = targetBySymbol.get(pos.symbol);
      if (!leg || leg.side !== pos.side) {
        closes.push({
          symbol: pos.symbol,
          side: pos.side,
          action: 'close',
          contracts: pos.contracts,
        });
      }
    }

    // 2. Целевые ноги: открыть новые, подравнять существующие.
    for (const leg of target) {
      const detail = details.get(leg.symbol);
      if (!detail) {
        skipped.push({ symbol: leg.symbol, reason: 'no_detail' });
        continue;
      }
      const price = markPrices.get(leg.symbol);
      if (!price || price <= 0) {
        skipped.push({ symbol: leg.symbol, reason: 'no_price' });
        continue;
      }
      const wanted = contractsFor(leg.notionalUsdt, price, detail);
      if (wanted < detail.minVol) {
        skipped.push({ symbol: leg.symbol, reason: 'below_min_vol' });
        continue;
      }

      const pos = currentBySymbol.get(leg.symbol);
      const held = pos && pos.side === leg.side ? pos.contracts : 0;
      const delta = wanted - held;
      if (held === 0) {
        opens.push({
          symbol: leg.symbol,
          side: leg.side,
          action: 'open',
          contracts: wanted,
        });
        continue;
      }
      // Подравнивание меньше минимального объёма биржа не примет, а гонять
      // ордера ради пары контрактов — лишние комиссии на ровном месте.
      if (Math.abs(delta) < detail.minVol) continue;
      if (delta > 0) {
        opens.push({
          symbol: leg.symbol,
          side: leg.side,
          action: 'open',
          contracts: delta,
        });
      } else {
        closes.push({
          symbol: leg.symbol,
          side: leg.side,
          action: 'close',
          contracts: -delta,
        });
      }
    }

    return { plans: [...closes, ...opens], skipped };
  }

  // --------------------------------------------------------------------
  // Ребаланс
  // --------------------------------------------------------------------

  async executeRebalance(): Promise<RebalanceOutcome> {
    const cfg = this.momentumConfig();
    const empty: RebalanceOutcome = {
      executed: false,
      plans: [],
      targetLongs: [],
      targetShorts: [],
      grossUsdt: 0,
      inMarket: true,
    };

    const equityUsdt = await this.resolveEquityUsdt();
    if (equityUsdt == null || equityUsdt <= 0) {
      await this.audit.log('warn', 'rebalance_skipped', {
        reason: 'equity_unavailable',
      });
      return { ...empty, reason: 'equity_unavailable' };
    }

    const exposureMult = await this.exposureForToday(cfg);
    const inMarket = exposureMult > 0;

    const closes = await this.loadDailyCloses(cfg);
    const asOfMs = lastCompletedUtcDay();
    const ranked = this.signal.rank(closes, asOfMs, cfg.lookbackDays);
    if (ranked.length < 6) {
      await this.audit.log('warn', 'rebalance_skipped', {
        reason: 'not_enough_symbols',
        rankedCount: ranked.length,
        universeSize: cfg.universe.length,
      });
      return { ...empty, reason: 'not_enough_symbols', inMarket };
    }

    const target = this.portfolio.build(ranked, equityUsdt, exposureMult, {
      quantile: cfg.quantile,
      grossExposure: cfg.grossExposure,
      minLegNotionalUsdt: cfg.minLegNotionalUsdt,
    });

    const current = await this.loadCurrentPositions();
    const symbols = new Set<string>([
      ...target.legs.map((l) => l.symbol),
      ...current.map((p) => p.symbol),
    ]);
    const details = await this.loadDetails([...symbols]);
    const marks = this.marksFromCloses(closes, [...symbols]);

    const { plans, skipped } = this.diff(current, target.legs, details, marks);

    const targetLongs = target.legs
      .filter((l) => l.side === 'long')
      .map((l) => l.symbol);
    const targetShorts = target.legs
      .filter((l) => l.side === 'short')
      .map((l) => l.symbol);

    for (const leg of skipped) {
      await this.audit.log('warn', 'leg_below_min', {
        symbol: leg.symbol,
        skipReason: leg.reason,
      });
    }

    const dayKey = new Date(asOfMs).toISOString().slice(0, 10);
    for (const plan of plans) {
      await this.executePlan(plan, cfg, details, marks, dayKey);
    }

    await this.persistRebalanceLog({
      targetLongs,
      targetShorts,
      plans,
      grossUsdt: target.grossUsdt,
      inMarket,
    });
    await this.scheduleNextRebalance(cfg.rebalanceDays);

    // HR-3: тип события — строка action, под-детали кладём под другими именами.
    await this.audit.log('info', 'rebalance_executed', {
      ordersCount: plans.length,
      longs: targetLongs.length,
      shorts: targetShorts.length,
      grossUsdt: round2(target.grossUsdt),
      equityUsdt: round2(equityUsdt),
      exposureMult,
      skippedLegs: skipped.length,
      mode: this.executionMode(),
    });

    return {
      executed: true,
      plans,
      targetLongs,
      targetShorts,
      grossUsdt: target.grossUsdt,
      inMarket,
    };
  }

  // --------------------------------------------------------------------
  // Ежедневный тик: эквити + crash-фильтр
  // --------------------------------------------------------------------

  async dailyEquityUpdate(): Promise<EquityUpdateOutcome> {
    const cfg = this.momentumConfig();
    // Сверка до расчёта эквити: и отчёты, и watchdog читают локальную таблицу,
    // поэтому она должна отражать биржу ещё до того, как по ней что-то решается.
    await this.reconcilePositionsWithExchange();
    const equityUsdt = await this.resolveEquityUsdt();
    if (equityUsdt == null || equityUsdt <= 0) {
      await this.audit.log('warn', 'equity_snapshot', {
        outcome: 'unavailable',
      });
      return {
        equityUsdt: null,
        exposureMult: 1,
        inMarket: true,
        flippedToCash: false,
      };
    }

    // Точка кривой относится к ПОСЛЕДНЕМУ ЗАВЕРШЁННОМУ дню UTC, а не к «сейчас»:
    // иначе «вчера» у фильтра зависело бы от времени запуска тика (HR-M2).
    const date = new Date(lastCompletedUtcDay());
    const series = await this.equitySeries(cfg.equityMaDays);
    const withToday = [...series, equityUsdt];
    const equityMa =
      withToday.length >= cfg.equityMaDays
        ? withToday.slice(-cfg.equityMaDays).reduce((s, x) => s + x, 0) /
          cfg.equityMaDays
        : null;
    const exposureMult = this.crashFilter.exposureForToday(
      withToday,
      cfg.equityMaDays,
      cfg.filterFloor,
    );
    const inMarket = exposureMult > 0;

    await this.drizzle.db
      .insert(strategyEquityDaily)
      .values({
        id: randomUUID(),
        date,
        equityUsdt,
        equityMa,
        inMarket,
        exposureApplied: exposureMult,
        createdAt: new Date(),
      })
      // Первая запись за день выигрывает: она ближе всего к закрытию дня.
      // Переписывать её вечерней эквити — значит подменить точку кривой, по
      // которой фильтр уже принял решение, и разойтись с бэктестом.
      .onConflictDoNothing({ target: strategyEquityDaily.date });

    await this.audit.log('info', 'equity_snapshot', {
      date: date.toISOString().slice(0, 10),
      equityUsdt: round2(equityUsdt),
      equityMa: equityMa == null ? null : round2(equityMa),
      inMarket,
    });

    const prev = await this.readBotState();
    const wasInMarket = prev?.filterInMarket ?? true;
    await this.saveFilterState(inMarket, equityMa);

    let flippedToCash = false;
    if (wasInMarket && !inMarket) {
      // HR-4: флип в кэш ОБЯЗАН закрывать позиции немедленно, а не ждать дня
      // ребаланса — именно на этом держится срез просадки с 27% до 12%.
      flippedToCash = true;
      await this.audit.log('warn', 'crash_filter_flip', {
        to: 'cash',
        equityUsdt: round2(equityUsdt),
        equityMa: equityMa == null ? null : round2(equityMa),
      });
      await this.closeAllPositions('crash_filter_flip');
    } else if (!wasInMarket && inMarket) {
      await this.audit.log('info', 'crash_filter_flip', {
        to: 'market',
        equityUsdt: round2(equityUsdt),
        equityMa: equityMa == null ? null : round2(equityMa),
      });
    }

    return { equityUsdt, exposureMult, inMarket, flippedToCash };
  }

  /**
   * Закрыть весь портфель. Единая точка выхода для crash-фильтра и circuit
   * breaker: оба обязаны работать независимо от того, разрешены ли входы.
   */
  async closeAllPositions(reason: string): Promise<OrderPlan[]> {
    const cfg = this.momentumConfig();
    const current = await this.loadCurrentPositions();
    if (current.length === 0) return [];

    const symbols = current.map((p) => p.symbol);
    const details = await this.loadDetails(symbols);
    const marks = await this.loadMarks(symbols);
    const plans: OrderPlan[] = current.map((p) => ({
      symbol: p.symbol,
      side: p.side,
      action: 'close',
      contracts: p.contracts,
    }));
    const dayKey = `${new Date().toISOString().slice(0, 10)}:${reason}`;
    for (const plan of plans) {
      await this.executePlan(plan, cfg, details, marks, dayKey);
    }
    await this.audit.log('warn', 'positions_closed_all', {
      closeReason: reason,
      count: plans.length,
    });
    return plans;
  }

  // --------------------------------------------------------------------
  // Исполнение одного ордера
  // --------------------------------------------------------------------

  private async executePlan(
    plan: OrderPlan,
    cfg: MomentumConfig,
    details: Map<string, ContractDetail>,
    marks: Map<string, number>,
    dayKey: string,
  ): Promise<void> {
    // Идемпотентность по (день, символ, действие, сторона): повтор тика после
    // сбоя не пошлёт второй такой же ордер и не удвоит ногу.
    //
    // Через `OrderIntentService`, а не своей реализацией: там уже есть обработка
    // PG_UNIQUE_VIOLATION — гонка двух потоков на одном ключе возвращает существующую
    // запись, а не бросает исключение, которое оборвало бы ребаланс посередине
    // и оставило портфель недособранным и ненейтральным (HR-M3).
    const idempotencyKey = `rebal:${dayKey}:${plan.symbol}:${plan.action}:${plan.side}`;
    const intent = await this.orderIntents.createIdempotent({
      idempotencyKey,
      provider: PROVIDER,
      side: `${plan.action}_${plan.side}`,
      status: 'submitted',
      payload: { ...plan },
    });
    if (!intent.created) {
      await this.audit.log('warn', 'order_duplicate_skipped', {
        symbol: plan.symbol,
        orderAction: plan.action,
        side: plan.side,
      });
      return;
    }

    const leverage = Math.max(1, cfg.maxLeverage);
    if (plan.action === 'open') {
      const lev = await this.futures.setLeverage(
        plan.symbol,
        leverage,
        plan.side,
      );
      if (!lev.ok) {
        // Не фатально: плечо могло быть выставлено ранее. Ордер всё равно
        // пробуем — биржа отклонит его, если плечо действительно неприемлемо.
        this.log.warn(`setLeverage ${plan.symbol}: ${lev.error}`);
      }
    }

    const res = await this.futures.submitOrder({
      symbol: plan.symbol,
      side: plan.side,
      action: plan.action,
      contracts: plan.contracts,
      type: 'market',
      leverage,
      clientOrderId: idempotencyKey,
    });

    if (!res.ok) {
      await this.orderIntents.updateById(intent.record.id, {
        status: 'failed',
        payload: { ...plan, error: res.error },
      });
      await this.audit.log('error', 'order_failed', {
        symbol: plan.symbol,
        orderAction: plan.action,
        side: plan.side,
        contracts: plan.contracts,
        error: res.error,
      });
      return;
    }
    await this.orderIntents.updateById(intent.record.id, {
      status: 'filled',
      payload: { ...plan, orderId: res.orderId },
    });

    const price = marks.get(plan.symbol) ?? 0;
    const detail = details.get(plan.symbol);
    if (plan.action === 'open') {
      await this.recordOpen(plan, price, detail, leverage);
    } else {
      await this.recordClose(plan, price, detail, cfg.takerFeePercent);
    }
  }

  private async recordOpen(
    plan: OrderPlan,
    price: number,
    detail: ContractDetail | undefined,
    leverage: number,
  ): Promise<void> {
    const contractSize = detail?.contractSize ?? 0;
    const notional = price * plan.contracts * contractSize;
    const existing = await this.openPositionRow(plan.symbol);
    const now = new Date();

    if (existing) {
      // Долив в ту же сторону: средняя цена входа — взвешенная по контрактам.
      const total = existing.contracts + plan.contracts;
      const avg =
        total > 0
          ? (existing.entryPrice * existing.contracts +
              price * plan.contracts) /
            total
          : price;
      await this.drizzle.db
        .update(futuresPosition)
        .set({
          contracts: total,
          entryPrice: avg,
          notionalUsdt: existing.notionalUsdt + notional,
          marginUsdt: (existing.notionalUsdt + notional) / leverage,
          updatedAt: now,
        })
        .where(eq(futuresPosition.id, existing.id));
    } else {
      await this.drizzle.db.insert(futuresPosition).values({
        id: randomUUID(),
        symbol: plan.symbol,
        side: plan.side,
        contracts: plan.contracts,
        entryPrice: price,
        leverage,
        notionalUsdt: notional,
        marginUsdt: leverage > 0 ? notional / leverage : notional,
        liquidationPrice: null,
        status: 'open',
        openedAt: now,
        updatedAt: now,
      });
    }

    await this.audit.log('info', 'position_opened', {
      symbol: plan.symbol,
      side: plan.side,
      contracts: plan.contracts,
      price,
      notionalUsdt: round2(notional),
    });
  }

  private async recordClose(
    plan: OrderPlan,
    price: number,
    detail: ContractDetail | undefined,
    takerFeePercent: number,
  ): Promise<void> {
    const row = await this.openPositionRow(plan.symbol);
    if (!row) {
      // Позиция была на бирже, но не в нашей таблице (ручное вмешательство или
      // потерянная запись) — закрытие всё равно исполнено, фиксируем факт.
      await this.audit.log('warn', 'position_closed', {
        symbol: plan.symbol,
        side: plan.side,
        contracts: plan.contracts,
        note: 'no_local_row',
      });
      return;
    }
    const contractSize = detail?.contractSize ?? 0;
    const closed = Math.min(plan.contracts, row.contracts);
    const dir = row.side === 'long' ? 1 : -1;
    const grossPnl = (price - row.entryPrice) * closed * contractSize * dir;
    const notionalClosed = price * closed * contractSize;
    // Комиссия обеих сторон round-trip — модель та же, что в бэктесте.
    const fees = (notionalClosed * takerFeePercent) / 100;
    const pnl = grossPnl - fees;
    const remaining = row.contracts - closed;
    const now = new Date();

    if (remaining > 0) {
      await this.drizzle.db
        .update(futuresPosition)
        .set({
          contracts: remaining,
          notionalUsdt: row.entryPrice * remaining * contractSize,
          realizedPnlUsdt: (row.realizedPnlUsdt ?? 0) + pnl,
          updatedAt: now,
        })
        .where(eq(futuresPosition.id, row.id));
    } else {
      await this.drizzle.db
        .update(futuresPosition)
        .set({
          status: 'closed',
          contracts: 0,
          closedAt: now,
          realizedPnlUsdt: (row.realizedPnlUsdt ?? 0) + pnl,
          updatedAt: now,
        })
        .where(eq(futuresPosition.id, row.id));
    }

    await this.audit.log('info', 'position_closed', {
      symbol: plan.symbol,
      side: plan.side,
      contracts: closed,
      price,
      realizedPnlUsdt: round2(pnl),
      partial: remaining > 0,
    });
  }

  // --------------------------------------------------------------------
  // Данные
  // --------------------------------------------------------------------

  private momentumConfig(): MomentumConfig {
    return {
      universe: this.config.get<string[]>('momentum.universe') ?? [],
      lookbackDays: this.config.get<number>('momentum.lookbackDays') ?? 21,
      quantile: this.config.get<number>('momentum.quantile') ?? 0.33,
      rebalanceDays: this.config.get<number>('momentum.rebalanceDays') ?? 14,
      equityMaDays: this.config.get<number>('momentum.equityMaDays') ?? 30,
      filterFloor: this.config.get<number>('momentum.filterFloor') ?? 0,
      grossExposure: this.config.get<number>('momentum.grossExposure') ?? 1,
      maxLeverage: this.config.get<number>('momentum.maxLeverage') ?? 3,
      takerFeePercent:
        this.config.get<number>('momentum.takerFeePercent') ?? 0.06,
      minLegNotionalUsdt:
        this.config.get<number>('momentum.minLegNotionalUsdt') ?? 20,
    };
  }

  private executionMode(): FuturesExecutionMode {
    return (
      this.config.get<FuturesExecutionMode>('futures.executionMode') ??
      FuturesExecutionMode.PAPER
    );
  }

  private isPaper(): boolean {
    return this.executionMode() === FuturesExecutionMode.PAPER;
  }

  /**
   * Эквити стратегии. Приоритет — биржа (`equity` уже включает нереализованный
   * PnL). В PAPER без ключей биржи эквити брать неоткуда, поэтому пересчитываем
   * её сами через `CapitalService.getSnapshot().expectedUsdt` — тот же расчёт,
   * что честно показывает `/stats` (банк + реализованный P&L закрытых бумажных
   * позиций + нереализованный P&L открытых). Важно: это ПЕРЕСЧИТЫВАЕТСЯ каждый
   * раз заново — натурально растёт/падает вместе с бумажными сделками, а не
   * замораживается на первом значении (именно это было причиной, почему
   * crash-фильтр и circuit breaker были в PAPER мёртвы — исправлено 2026-07-25).
   */
  private async resolveEquityUsdt(): Promise<number | null> {
    const assets = await this.futures.getAssets();
    if (assets.ok && assets.assets.equityUsdt > 0) {
      return assets.assets.equityUsdt;
    }
    if (!this.isPaper()) {
      this.log.warn(
        `Эквити с биржи недоступно: ${assets.ok ? 'нулевой баланс' : assets.error}`,
      );
      return null;
    }
    const snap = await this.capital.getSnapshot();
    if (snap.summary.entryCount === 0) return null;
    return snap.expectedUsdt > 0 ? snap.expectedUsdt : null;
  }

  /** Серия дневной эквити (последние `maLen` точек, по возрастанию даты). */
  private async equitySeries(maLen: number): Promise<number[]> {
    const rows = await this.drizzle.db
      .select({ equityUsdt: strategyEquityDaily.equityUsdt })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(Math.max(1, maLen));
    return rows.map((r) => r.equityUsdt).reverse();
  }

  /**
   * Экспозиция на сегодня по УЖЕ записанной кривой (без сегодняшней точки) —
   * ровно то, что делает бэктест: решение принимается по данным до вчера.
   */
  private async exposureForToday(cfg: MomentumConfig): Promise<number> {
    const series = await this.equitySeries(cfg.equityMaDays);
    return this.crashFilter.exposureForToday(
      series,
      cfg.equityMaDays,
      cfg.filterFloor,
    );
  }

  /**
   * Дневные закрытия по универсуму: символ → (UTC-полночь → close). Ключи —
   * openTime бара, как их ждёт `MomentumSignalService`. Символ, по которому
   * биржа не отдала историю, просто выпадает из ранга (это штатно: молодой
   * листинг физически не имеет lookback-истории).
   */
  private async loadDailyCloses(
    cfg: MomentumConfig,
  ): Promise<Map<string, Map<number, number>>> {
    const need = cfg.lookbackDays + 5;
    const out = new Map<string, Map<number, number>>();
    for (const symbol of cfg.universe) {
      const res = await this.futures.getKlines(symbol, '1d', need);
      await sleep(PUBLIC_REQUEST_GAP_MS);
      if (!res.ok) {
        this.log.warn(`klines ${symbol}: ${res.error}`);
        continue;
      }
      const byDay = new Map<number, number>();
      for (const c of res.candles) {
        byDay.set(utcDayStart(c.openTime), c.close);
      }
      if (byDay.size > 0) out.set(symbol, byDay);
    }
    return out;
  }

  /**
   * Марк-цены для сайзинга берём из последнего дневного бара, а не отдельным
   * запросом тикера: это экономит по запросу на символ (27 лишних вызовов
   * ловят rate-limit), а расхождение внутри дня не влияет на округление до
   * контрактов заметно.
   */
  private marksFromCloses(
    closes: Map<string, Map<number, number>>,
    symbols: string[],
  ): Map<string, number> {
    const marks = new Map<string, number>();
    for (const symbol of symbols) {
      const byDay = closes.get(symbol);
      if (!byDay || byDay.size === 0) continue;
      const lastDay = Math.max(...byDay.keys());
      const price = byDay.get(lastDay);
      if (price && price > 0) marks.set(symbol, price);
    }
    return marks;
  }

  /** Цены для внепланового закрытия (кривой истории под рукой нет). */
  private async loadMarks(symbols: string[]): Promise<Map<string, number>> {
    const marks = new Map<string, number>();
    for (const symbol of symbols) {
      const res = await this.futures.getTicker(symbol);
      await sleep(PUBLIC_REQUEST_GAP_MS);
      if (res.ok)
        marks.set(symbol, res.ticker.fairPrice || res.ticker.lastPrice);
    }
    return marks;
  }

  private async loadDetails(
    symbols: string[],
  ): Promise<Map<string, ContractDetail>> {
    const out = new Map<string, ContractDetail>();
    const now = Date.now();
    for (const symbol of symbols) {
      const cached = this.detailCache.get(symbol);
      if (cached && now - cached.at < DETAIL_CACHE_TTL_MS) {
        out.set(symbol, cached.detail);
        continue;
      }
      const res = await this.futures.getContractDetail(symbol);
      await sleep(PUBLIC_REQUEST_GAP_MS);
      if (!res.ok) {
        this.log.warn(`contract detail ${symbol}: ${res.error}`);
        continue;
      }
      this.detailCache.set(symbol, { detail: res.detail, at: now });
      out.set(symbol, res.detail);
    }
    return out;
  }

  /**
   * Текущие позиции. В PAPER источник правды — наша таблица (на бирже наших
   * позиций нет вовсе), в TESTNET/LIVE — биржа: расхождение с локальной
   * записью означает, что права биржа, а не мы.
   */
  private async loadCurrentPositions(): Promise<FuturesPositionInfo[]> {
    if (!this.isPaper()) {
      const res = await this.futures.getPositions();
      if (res.ok) return res.positions;
      this.log.warn(`getPositions: ${res.error} — падаем на локальную запись`);
    }
    const rows = await this.drizzle.db
      .select()
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    return rows.map((r) => ({
      symbol: r.symbol,
      side: r.side === 'short' ? ('short' as const) : ('long' as const),
      contracts: r.contracts,
      entryPrice: r.entryPrice,
      leverage: r.leverage,
      liquidationPrice: r.liquidationPrice,
      positionId: null,
      realizedPnlUsdt: r.realizedPnlUsdt ?? 0,
    }));
  }

  private async openPositionRow(
    symbol: string,
  ): Promise<FuturesPositionRow | null> {
    return this.drizzle.db
      .select()
      .from(futuresPosition)
      .where(
        and(
          eq(futuresPosition.symbol, symbol),
          eq(futuresPosition.status, 'open'),
        ),
      )
      .limit(1)
      .then((r) => r[0] ?? null);
  }

  private async persistRebalanceLog(p: {
    targetLongs: string[];
    targetShorts: string[];
    plans: OrderPlan[];
    grossUsdt: number;
    inMarket: boolean;
  }): Promise<void> {
    await this.drizzle.db.insert(rebalanceLog).values({
      id: randomUUID(),
      ts: new Date(),
      targetLongs: p.targetLongs,
      targetShorts: p.targetShorts,
      ordersPlaced: p.plans,
      grossExposureUsdt: p.grossUsdt,
      filterInMarket: p.inMarket,
      executionMode: this.executionMode(),
    });
  }

  private async readBotState() {
    return this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, 'default'))
      .limit(1)
      .then((r) => r[0] ?? null);
  }

  private async saveFilterState(
    inMarket: boolean,
    equityMa: number | null,
  ): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({
        filterInMarket: inMarket,
        lastEquityMa: equityMa,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, 'default'));
  }

  private async scheduleNextRebalance(rebalanceDays: number): Promise<void> {
    const next = new Date(Date.now() + rebalanceDays * DAY_MS);
    await this.drizzle.db
      .update(botState)
      .set({ nextRebalanceAt: next, updatedAt: new Date() })
      .where(eq(botState.id, 'default'));
  }

  /**
   * Сверка локальной таблицы позиций с биржей (только TESTNET/LIVE). Нужна
   * потому, что `submitOrder` может вернуть ошибку сети уже ПОСЛЕ того, как
   * биржа приняла ордер: тогда позиция реально открыта, а локальной строки нет.
   *
   * Сам ребаланс от этого не ломается — `loadCurrentPositions()` в не-PAPER
   * читает истину с биржи и `diff`自 выправляется. Но локальную таблицу читают
   * отчёты и, что важнее, `countOpenPositions()` в watchdog: без сверки watchdog
   * считал бы, что позиций нет, и молчал бы о зависшем тике при реально открытом
   * портфеле. В старом спот-коде эту роль играла подсистема `unreconciled_fill`;
   * здесь достаточно сверки, потому что источник правды — биржа, а не наша БД.
   */
  private async reconcilePositionsWithExchange(): Promise<void> {
    if (this.isPaper()) return;
    const res = await this.futures.getPositions();
    if (!res.ok) {
      this.log.warn(`reconcile: getPositions недоступен (${res.error})`);
      return;
    }
    const onExchange = new Map(res.positions.map((p) => [p.symbol, p]));
    const localRows = await this.drizzle.db
      .select()
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    const localSymbols = new Set(localRows.map((r) => r.symbol));
    const now = new Date();

    // Локально «открыта», а на бирже её нет → позиция закрыта мимо нас.
    for (const row of localRows) {
      if (onExchange.has(row.symbol)) continue;
      await this.drizzle.db
        .update(futuresPosition)
        .set({ status: 'closed', contracts: 0, closedAt: now, updatedAt: now })
        .where(eq(futuresPosition.id, row.id));
      await this.audit.log('warn', 'position_reconciled', {
        symbol: row.symbol,
        resolution: 'closed_on_exchange',
      });
    }

    // На бирже есть, локально нет → ордер прошёл, а запись потерялась.
    for (const [symbol, pos] of onExchange) {
      if (localSymbols.has(symbol)) continue;
      await this.drizzle.db.insert(futuresPosition).values({
        id: randomUUID(),
        symbol,
        side: pos.side,
        contracts: pos.contracts,
        entryPrice: pos.entryPrice,
        leverage: pos.leverage,
        notionalUsdt: pos.entryPrice * pos.contracts,
        marginUsdt:
          pos.leverage > 0
            ? (pos.entryPrice * pos.contracts) / pos.leverage
            : pos.entryPrice * pos.contracts,
        liquidationPrice: pos.liquidationPrice,
        status: 'open',
        openedAt: now,
        updatedAt: now,
      });
      await this.audit.log('warn', 'position_reconciled', {
        symbol,
        resolution: 'restored_from_exchange',
        contracts: pos.contracts,
      });
    }
  }
}

/**
 * Нотионал → контракты с уважением шага объёма. Формула HR-M3:
 * `contracts = round(нотионал / (цена × contractSize) / volUnit) × volUnit`.
 * Объём считается в КОНТРАКТАХ, не в базовой монете — на MEXC это разные числа
 * (ETH_USDT: 1 контракт = 0.01 ETH).
 */
export function contractsFor(
  notionalUsdt: number,
  price: number,
  detail: ContractDetail,
): number {
  if (price <= 0 || detail.contractSize <= 0) return 0;
  const raw = notionalUsdt / (price * detail.contractSize);
  const step = detail.volUnit > 0 ? detail.volUnit : 1;
  const rounded = Math.round(raw / step) * step;
  const capped = Math.min(rounded, detail.maxVol);
  // Плавающая точка после деления на дробный шаг даёт хвосты вида 3.0000000004.
  return Number(capped.toFixed(8));
}

/** Начало суток UTC для метки времени бара. */
export function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** Последний ЗАВЕРШЁННЫЙ день UTC — точка, на которую нет lookahead. */
export function lastCompletedUtcDay(now = Date.now()): number {
  return utcDayStart(now) - DAY_MS;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
