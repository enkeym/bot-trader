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
import { twrStep } from '../capital/capital-ledger.util';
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

export type ResizeSkipReason =
  | 'equity_unavailable'
  | 'in_cash'
  | 'no_baskets'
  | 'prices_incomplete';

/** Итог пересайза портфеля под новый банк (HR-M9 п.6). */
export interface ResizeOutcome {
  executed: boolean;
  reason?: ResizeSkipReason;
  plans: OrderPlan[];
  grossUsdt: number;
}

export interface EquityUpdateOutcome {
  equityUsdt: number | null;
  /** Сводка по портфелю: средняя экспозиция лейнов (доля портфеля в рынке). */
  exposureMult: number;
  /** Экспозиция КАЖДОГО лейна, индекс = номер лейна (длина `MOM_TRANCHES`). */
  laneExposure: number[];
  /** Хотя бы один лейн в рынке. */
  inMarket: boolean;
  /** ВСЕ лейны ушли в кэш на этом тике → позиции закрыты (HR-4). */
  flippedToCash: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Фандинг на MEXC списывается каждые 8 часов. */
const FUNDING_INTERVAL_MS = 8 * 60 * 60 * 1000;
/** Провайдер в OrderIntent — отделяет фьючерсные интенты от спотовых. */
const PROVIDER = 'mexc_futures';
/** Пауза между публичными запросами: 27 символов подряд ловят code 510. */
const PUBLIC_REQUEST_GAP_MS = 120;
/** Спеки контракта меняются крайне редко — держим сутки. */
const DETAIL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Сколько раз добирать символы, по которым биржа не отдала свечи. */
const KLINE_RETRY_PASSES = 2;
/** Пауза перед добором, когда rate-limit ни при чём (сетевой сбой). */
const KLINE_RETRY_DELAY_MS = 3_000;
/**
 * Доля символов ноги, ниже которой её дневной ретёрн считать нельзя. Ранг из 8
 * имён, посчитанный по двум доехавшим, — это уже другая стратегия, а не та, что
 * проверена parity-тестами.
 */
const LEG_MIN_COVERAGE = 0.75;
/**
 * Сколько последних точек кривой просматривать в поисках пропусков для дозаполнения:
 * заведомо шире окна свечей `loadDailyCloses`, глубже всё равно нечем считать.
 */
const SHADOW_BACKFILL_MAX_ROWS = 40;

/** Строка состояния бота — тип берём из схемы, чтобы не разъехаться с ней. */
type BotStateRow = typeof botState.$inferSelect;

/** Одна корзина кольцевого буфера траншей (HR-M9). */
interface StoredBasket {
  longs: string[];
  shorts: string[];
  /** Когда корзина отобрана (UTC-полночь дня ранжирования). */
  atMs: number;
  /**
   * Номер лейна = СЛОТ кольца: новая корзина наследует номер вытесненной,
   * поэтому у лейна есть непрерывная история — именно по ней строится сырая
   * кривая транша и решение его crash-фильтра
   * (`docs/STRATEGY_TRANCHE_FILTER_PLAN.md`).
   */
  lane: number;
}

/**
 * Сетка ребалансов при N траншах — ЗЕРКАЛО `rebalanceDayIndex` из оракула
 * (`backtest/momentum-core.ts`). Инстант j приходится на день
 * `round(j * rebalanceDays / tranches)`, счёт дней — от эпохи, а не от
 * последнего обновления. Это принципиально: якорение на предыдущее событие
 * копит ошибку округления (14/3 = 4.67 дня → шаг 5 → жизнь корзины 15 дней), и
 * каденция уползает от валидированной. Абсолютный грид не дрейфует никогда.
 *
 * `tranches <= 1` сюда не попадает: одна корзина живёт по `nextRebalanceAt`,
 * ровно как до появления траншей.
 */
export function isTrancheRebalanceDay(
  dayMs: number,
  rebalanceDays: number,
  tranches: number,
): boolean {
  const day = Math.floor(dayMs / DAY_MS);
  const j = Math.round((day * tranches) / rebalanceDays);
  return Math.round((j * rebalanceDays) / tranches) === day;
}

/**
 * Первый номер лейна, который ещё не занят корзинами буфера (прогрев, пока
 * траншей меньше `tranches`). Заняты все — возвращаем 0: такого быть не должно
 * (полный буфер всегда что-то вытесняет), но падать из-за этого тику незачем.
 */
export function nextFreeLane(taken: number[], tranches: number): number {
  const used = new Set(taken);
  for (let lane = 0; lane < Math.max(1, tranches); lane += 1) {
    if (!used.has(lane)) return lane;
  }
  return 0;
}

/** Ближайший день сетки СТРОГО после указанного. */
export function nextTrancheDay(
  afterMs: number,
  rebalanceDays: number,
  tranches: number,
): number {
  let day = Math.floor(afterMs / DAY_MS) + 1;
  for (let i = 0; i <= rebalanceDays; i += 1, day += 1) {
    if (isTrancheRebalanceDay(day * DAY_MS, rebalanceDays, tranches)) {
      return day * DAY_MS;
    }
  }
  return utcDayStart(afterMs) + rebalanceDays * DAY_MS;
}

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
  tranches: number;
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

    const laneExposure = await this.laneExposuresForToday(cfg);
    const inMarket = laneExposure.some((e) => e > 0);

    const closes = await this.loadDailyCloses(cfg);
    const asOfMs = lastCompletedUtcDay();

    // Состав берём из буфера корзин, а НЕ ранжируем здесь заново. Раньше ранг
    // считался в двух местах (тут и в updateShadowCurve) на сдвинутых на сутки
    // расписаниях — теневая кривая и реальный портфель жили по разным составам.
    // Буфер обновляется дневным тиком ДО этого вызова, поэтому он уже свежий.
    const baskets = this.readBaskets(await this.readBotState());
    if (baskets.length === 0) {
      await this.audit.log('warn', 'rebalance_skipped', {
        reason: 'no_baskets',
        universeSize: cfg.universe.length,
      });
      return { ...empty, reason: 'no_baskets', inMarket };
    }

    // Каждая корзина идёт в цель со СВОЕЙ экспозицией — транш, чья кривая ниже
    // своей SMA, участвует с долей `MOM_FILTER_FLOOR`, остальные — полной.
    const target = this.portfolio.buildFromBaskets(
      baskets,
      equityUsdt,
      basketExposures(baskets, laneExposure),
      {
        quantile: cfg.quantile,
        grossExposure: cfg.grossExposure,
        minLegNotionalUsdt: cfg.minLegNotionalUsdt,
      },
    );
    await this.auditDroppedDust(target.droppedDust ?? []);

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

    await this.auditSkippedLegs(skipped);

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
    await this.scheduleNextRebalance(cfg);

    // HR-3: тип события — строка action, под-детали кладём под другими именами.
    await this.audit.log('info', 'rebalance_executed', {
      ordersCount: plans.length,
      longs: targetLongs.length,
      shorts: targetShorts.length,
      grossUsdt: round2(target.grossUsdt),
      equityUsdt: round2(equityUsdt),
      exposureMult: meanExposure(laneExposure),
      lanesInMarket: laneExposure.filter((e) => e > 0).length,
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

  /**
   * Пересайз портфеля под изменившийся банк — сразу после записи депозита или
   * вывода в ledger, а не через транш (HR-M9 п.6). До этого пополнение две
   * недели лежало без работы, а вывод оставлял плечо выше валидированного:
   * именно так PAPER-форвард расходился с реплеем.
   *
   * Это НЕ ребаланс: состав берётся из того же буфера корзин, ранг не
   * считается, точка кривой и `nextRebalanceAt` не трогаются — меняется только
   * размер уже выбранных ног. Марки — живые тикеры пакетом (`loadMarks`): в
   * PAPER это и есть цена филла. Нет цены хотя бы по одной ноге → ноль
   * ордеров: пересайзить половину портфеля значит сломать нейтральность (HR-M3).
   *
   * Ключ идемпотентности — `rebal:resize:{ledgerEntryId}:…`: повтор по той же
   * записи ledger (ретрай, двойное нажатие) не удвоит ногу.
   */
  async resizeToEquity(ledgerEntryId: string): Promise<ResizeOutcome> {
    const cfg = this.momentumConfig();
    const empty: ResizeOutcome = { executed: false, plans: [], grossUsdt: 0 };
    const skip = async (reason: ResizeSkipReason): Promise<ResizeOutcome> => {
      // Кэш и пустой буфер — штатные состояния, а не проблема данных.
      const level =
        reason === 'in_cash' || reason === 'no_baskets' ? 'info' : 'warn';
      await this.audit.log(level, 'resize_skipped', { reason, ledgerEntryId });
      return { ...empty, reason };
    };

    const equityUsdt = await this.resolveEquityUsdt();
    if (equityUsdt == null || equityUsdt <= 0)
      return skip('equity_unavailable');

    // Фильтр увёл в кэш ВСЕ транши: позиций нет и открывать их сейчас нельзя —
    // размер подхватит возврат в рынок. Ушла часть лейнов — пересайз идёт
    // штатно, их доля просто нулевая. Экспозиции берутся по уже записанным
    // кривым, как в executeRebalance.
    const laneExposure = await this.laneExposuresForToday(cfg);
    if (!laneExposure.some((e) => e > 0)) return skip('in_cash');

    const baskets = this.readBaskets(await this.readBotState());
    if (baskets.length === 0) return skip('no_baskets');

    const outcome = await this.applyTarget(
      cfg,
      baskets,
      equityUsdt,
      laneExposure,
      `resize:${ledgerEntryId}`,
      'resize',
      { ledgerEntryId },
    );
    if (outcome.reason != null) return skip(outcome.reason);

    await this.audit.log('info', 'portfolio_resized', {
      ledgerEntryId,
      resizeReason: 'bank_change',
      ordersCount: outcome.plans.length,
      grossUsdt: round2(outcome.grossUsdt),
      equityUsdt: round2(equityUsdt),
      exposureMult: meanExposure(laneExposure),
      skippedLegs: outcome.skipped,
      mode: this.executionMode(),
    });
    return {
      executed: true,
      plans: outcome.plans,
      grossUsdt: outcome.grossUsdt,
    };
  }

  /**
   * Пересайз под новый вектор экспозиций лейнов — в ТОТ ЖЕ тик, что флип
   * (HR-4). Состав не меняется: тот же буфер корзин, что и в ребалансе,
   * меняется только размер ног транша, ушедшего в кэш.
   *
   * Ключ идемпотентности — `flip:{день}:{лейны}`: повторный тик того же дня
   * (кнопка /tick) не отправит те же ордера второй раз.
   */
  private async resizeToLaneExposure(
    cfg: MomentumConfig,
    equityUsdt: number,
    laneExposure: number[],
    date: Date,
    flippedLanes: number[],
  ): Promise<void> {
    const baskets = this.readBaskets(await this.readBotState());
    if (baskets.length === 0) return;

    const day = date.toISOString().slice(0, 10);
    const outcome = await this.applyTarget(
      cfg,
      baskets,
      equityUsdt,
      laneExposure,
      `flip:${day}:${flippedLanes.join('-')}`,
      'crash_filter_flip',
      { lanes: flippedLanes },
    );
    if (outcome.reason != null) return;

    await this.audit.log('warn', 'portfolio_resized', {
      resizeReason: 'crash_filter_flip',
      lanes: flippedLanes,
      ordersCount: outcome.plans.length,
      grossUsdt: round2(outcome.grossUsdt),
      equityUsdt: round2(equityUsdt),
      exposureMult: meanExposure(laneExposure),
      skippedLegs: outcome.skipped,
      mode: this.executionMode(),
    });
  }

  /**
   * Общее ядро пересайза (банк изменился или лейн флипнул в кэш): из буфера
   * корзин и вектора экспозиций строится цель и исполняется diff против
   * текущих позиций. Ранг НЕ считается, точка кривой и `nextRebalanceAt` не
   * трогаются (HR-M9 п.1).
   *
   * Марки — живые тикеры пакетом: в PAPER это и есть цена филла. Нет цены хотя бы
   * по одной ноге → ноль ордеров: пересайзить половину портфеля значит сломать
   * нейтральность (HR-M3).
   */
  private async applyTarget(
    cfg: MomentumConfig,
    baskets: StoredBasket[],
    equityUsdt: number,
    laneExposure: number[],
    dayKey: string,
    stage: 'resize' | 'crash_filter_flip',
    meta: Record<string, unknown>,
  ): Promise<{
    plans: OrderPlan[];
    grossUsdt: number;
    skipped: number;
    reason?: ResizeSkipReason;
  }> {
    const target = this.portfolio.buildFromBaskets(
      baskets,
      equityUsdt,
      basketExposures(baskets, laneExposure),
      {
        quantile: cfg.quantile,
        grossExposure: cfg.grossExposure,
        minLegNotionalUsdt: cfg.minLegNotionalUsdt,
      },
    );
    await this.auditDroppedDust(target.droppedDust ?? []);

    const current = await this.loadCurrentPositions();
    const symbols = [
      ...new Set<string>([
        ...target.legs.map((l) => l.symbol),
        ...current.map((p) => p.symbol),
      ]),
    ];
    const marks = await this.loadMarks(symbols);
    const missing = symbols.filter((s) => (marks.get(s) ?? 0) <= 0);
    if (missing.length > 0) {
      await this.audit.log('warn', 'prices_incomplete', {
        stage,
        missing,
        ...meta,
      });
      return {
        plans: [],
        grossUsdt: 0,
        skipped: 0,
        reason: 'prices_incomplete',
      };
    }
    const details = await this.loadDetails(symbols);

    const { plans, skipped } = this.diff(current, target.legs, details, marks);
    await this.auditSkippedLegs(skipped);
    for (const plan of plans) {
      await this.executePlan(plan, cfg, details, marks, dayKey);
    }
    return { plans, grossUsdt: target.grossUsdt, skipped: skipped.length };
  }

  /**
   * Нога схлопнулась при неттинге до пыли. Единичный случай нормален, но если
   * их много — траншей больше, чем тянет банк, и портфель уже не тот, что
   * валидирован. Молчать об этом нельзя.
   */
  private async auditDroppedDust(dust: TargetLeg[]): Promise<void> {
    for (const leg of dust) {
      await this.audit.log('warn', 'leg_below_min', {
        symbol: leg.symbol,
        skipReason: 'net_dust',
        notionalUsdt: round2(leg.notionalUsdt),
      });
    }
  }

  private async auditSkippedLegs(skipped: SkippedLeg[]): Promise<void> {
    for (const leg of skipped) {
      await this.audit.log('warn', 'leg_below_min', {
        symbol: leg.symbol,
        skipReason: leg.reason,
      });
    }
  }

  // --------------------------------------------------------------------
  // Ежедневный тик: эквити + crash-фильтр
  // --------------------------------------------------------------------

  async dailyEquityUpdate(): Promise<EquityUpdateOutcome> {
    const cfg = this.momentumConfig();
    // Сверка до расчёта эквити: и отчёты, и watchdog читают локальную таблицу,
    // поэтому она должна отражать биржу ещё до того, как по ней что-то решается.
    await this.reconcilePositionsWithExchange();
    // Фандинг начисляем ДО снимка эквити: в PAPER он входит в бумажный P&L, и
    // точка кривой должна его уже учитывать.
    await this.accrueFunding();
    const equityUsdt = await this.resolveEquityUsdt();
    if (equityUsdt == null || equityUsdt <= 0) {
      await this.audit.log('warn', 'equity_snapshot', {
        outcome: 'unavailable',
      });
      return {
        equityUsdt: null,
        exposureMult: 1,
        laneExposure: new Array<number>(Math.max(1, cfg.tranches)).fill(1),
        inMarket: true,
        flippedToCash: false,
      };
    }

    // Точка кривой относится к ПОСЛЕДНЕМУ ЗАВЕРШЁННОМУ дню UTC, а не к «сейчас»:
    // иначе «вчера» у фильтра зависело бы от времени запуска тика (HR-M2).
    const date = new Date(lastCompletedUtcDay());
    // F6: повторный тик за тот же день (кнопка /tick) не должен добавлять
    // точку ПОВЕРХ уже записанной — первая запись выигрывает через
    // onConflictDoNothing, а добавление второй растягивает окно SMA на день и
    // может флипнуть фильтр посреди дня, а не по его закрытию, как в бэктесте.
    const alreadyRecordedToday = await this.hasEquityPointFor(date);

    // F8: вход фильтра — СЫРАЯ кривая стратегии, а не эквити счёта. Считаем её
    // здесь же, потому что дневные закрытия нужны и для неё, и для теневой
    // корзины (см. updateShadowCurve).
    const closes = await this.loadDailyCloses(cfg);
    const shadow = await this.updateShadowCurve(
      cfg,
      closes,
      date,
      alreadyRecordedToday,
    );
    const equityMa =
      shadow.series.length >= cfg.equityMaDays
        ? shadow.series.slice(-cfg.equityMaDays).reduce((s, x) => s + x, 0) /
          cfg.equityMaDays
        : null;
    // Решение принимает КАЖДЫЙ транш по СВОЕЙ кривой (вариант B,
    // `docs/STRATEGY_TRANCHE_FILTER_PLAN.md`): портфель собирается как нетто по
    // лейнам с их экспозициями, а не гасится целиком по общей кривой.
    const lanes = this.laneExposures(shadow.laneSeries, shadow.series, cfg);
    const laneExposure = lanes.exposures;
    // Сводка для читателей, которым нужно одно число (строка кривой, отчёты,
    // диагностика): доля портфеля, стоящая в рынке.
    const exposureMult = meanExposure(laneExposure);
    const lanesInMarket = laneExposure.map((e) => e > 0);
    const inMarket = lanesInMarket.some(Boolean);

    // F4: денежные потоки не должны выглядеть как прибыль/просадка — circuit
    // breaker считается по TWR-индексу, очищенному от пополнений и выводов.
    const twr = await this.computeTwrPoint(equityUsdt);

    await this.drizzle.db
      .insert(strategyEquityDaily)
      .values({
        id: randomUUID(),
        date,
        equityUsdt,
        equityMa,
        inMarket,
        exposureApplied: exposureMult,
        strategyIndex: shadow.index,
        laneIndexes: shadow.laneIndexes,
        laneExposure,
        netContributedUsdt: twr.netContributedUsdt,
        twrIndex: twr.index,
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
      lanesInMarket: lanesInMarket.filter(Boolean).length,
    });

    // Кривых лейнов ещё нет (бэкфилл не прошёл, база младше перехода) — решение
    // приняла общая кривая. Это временная деградация, а не норма: без неё
    // пер-траншевый фильтр молча стоял бы на полной экспозиции всё окно SMA.
    if (lanes.degraded && !alreadyRecordedToday) {
      await this.audit.log('warn', 'lane_curves_unavailable', {
        tranches: cfg.tranches,
        blendedPoints: shadow.series.length,
        date: date.toISOString().slice(0, 10),
      });
    }

    const prev = await this.readBotState();
    const prevLanes = asFlagVector(
      prev?.laneFilterInMarket,
      laneExposure.length,
      prev?.filterInMarket ?? true,
    );
    await this.saveFilterState(inMarket, equityMa, lanesInMarket);

    const flippedLanes: number[] = [];
    const returnedLanes: number[] = [];
    for (let lane = 0; lane < lanesInMarket.length; lane += 1) {
      if (prevLanes[lane] && !lanesInMarket[lane]) flippedLanes.push(lane);
      if (!prevLanes[lane] && lanesInMarket[lane]) returnedLanes.push(lane);
    }
    // HR-3: тип события — имя `crash_filter_flip`, под-детали под своими именами.
    const flipMeta = {
      lanesInMarket: lanesInMarket.filter(Boolean).length,
      tranches: laneExposure.length,
      equityUsdt: round2(equityUsdt),
      equityMa: equityMa == null ? null : round2(equityMa),
    };
    for (const lane of flippedLanes) {
      await this.audit.log('warn', 'crash_filter_flip', {
        to: 'cash',
        lane,
        ...flipMeta,
      });
    }
    for (const lane of returnedLanes) {
      await this.audit.log('info', 'crash_filter_flip', {
        to: 'market',
        lane,
        ...flipMeta,
      });
    }

    // HR-4: выход НИКОГДА не ждёт дня ребаланса. Все лейны в кэше — закрываем
    // всё; ушла ЧАСТЬ лейнов — портфель пересобирается под оставшиеся тем же
    // тиком, иначе транш, ушедший в кэш, стоял бы в рынке до ребаланса. Полное
    // закрытие на флипе одного лейна, наоборот, дало бы самому шумному траншу
    // сносить весь портфель и платить комиссию дважды.
    let flippedToCash = false;
    if (flippedLanes.length > 0) {
      if (inMarket) {
        await this.resizeToLaneExposure(
          cfg,
          equityUsdt,
          laneExposure,
          date,
          flippedLanes,
        );
      } else {
        flippedToCash = true;
        await this.closeAllPositions('crash_filter_flip');
      }
    }

    // Проверка ликвидации — после возможного закрытия: если позиции уже
    // закрыты флипом, проверять нечего, а лишний алерт только шумит.
    if (!flippedToCash) await this.checkLiquidationDistance();

    return { equityUsdt, exposureMult, laneExposure, inMarket, flippedToCash };
  }

  /**
   * F8 — сырая («теневая») кривая стратегии: та, что была бы, если бы мы всегда
   * стояли в рынке. ИМЕННО она вход crash-фильтра, как в бэктесте
   * (`backtest/momentum-core.ts::equityFilterCore` строит `eq` по СЫРЫМ
   * ретёрнам и применяет экспозицию только к выходу).
   *
   * Почему нельзя по эквити счёта: как только фильтр уводит в кэш, позиций нет,
   * реальная эквити становится константой, окно SMA заполняется одним и тем же
   * числом — и условие «вчерашняя эквити > SMA» перестаёт выполняться НАВСЕГДА.
   * Бот, однажды ушедший в кэш, больше никогда не вернулся бы в рынок.
   *
   * Поэтому теневая корзина обновляется по расписанию ребаланса ВСЕГДА, даже
   * когда реальных позиций нет, а её дневной ретёрн двигает индекс.
   */
  private async updateShadowCurve(
    cfg: MomentumConfig,
    closes: Map<string, Map<number, number>>,
    date: Date,
    alreadyRecordedToday: boolean,
  ): Promise<{
    index: number | null;
    series: number[];
    laneIndexes: (number | null)[];
    laneSeries: number[][];
  }> {
    const state = await this.readBotState();
    const baskets = this.readBaskets(state);
    const pendingCost = state?.shadowPendingCost ?? 0;
    const lanePending = asCostVector(state?.lanePendingCost, cfg.tranches);

    const asOfMs = date.getTime();
    // Комиссия смены корзины была отложена с прошлого ребаланса (в оракуле она
    // относится к отрезку, начинающемуся в день ребаланса).
    //
    // null, а НЕ 0: раньше нехватка цен записывалась как «день без движения».
    // В просадке это систематически завышало кривую (реальные −1.6% и −2.0%
    // ушли в 0.000% 13 и 19 августа 2026), а crash-фильтр решает именно по ней —
    // то есть предохранитель молча получал приукрашенный вход. Формула верна,
    // ломался ВХОД: parity-тесты такое не ловят (HR-M6).
    const rawRet = this.basketsDailyReturn(closes, baskets, asOfMs);
    const dailyRet = rawRet == null ? null : rawRet - pendingCost;

    // То же по КАЖДОМУ лейну отдельно: именно своя кривая, а не общая, будет
    // входом crash-фильтра транша. Комиссия смены корзины вычитается СВОЯ:
    // внутри лейна оборачивается вся его корзина, а не 1/N портфеля.
    const laneRets = new Array<number | null>(cfg.tranches).fill(null);
    for (const b of baskets) {
      if (b.lane < 0 || b.lane >= laneRets.length) continue;
      const raw = this.basketDailyReturn(closes, b, asOfMs);
      laneRets[b.lane] = raw == null ? null : raw - (lanePending[b.lane] ?? 0);
    }

    // Пропущенные ранее дни дозаполняем ДО сегодняшней точки: иначе сегодняшний
    // ретёрн прицепится к индексу позавчерашнего дня, и вчерашнее движение
    // рынка исчезнет из кривой навсегда.
    const prev = await this.backfillShadowGaps(
      closes,
      baskets,
      asOfMs,
      cfg.tranches,
    );
    const prevIndex = prev.index;
    const index = alreadyRecordedToday
      ? ((await this.strategyIndexFor(date)) ?? prevIndex)
      : dailyRet == null
        ? null
        : (prevIndex ?? 1) * (1 + dailyRet);

    // Кривая лейна тянется от его собственного последнего значения: лейны
    // пропускают дни независимо друг от друга (у каждого свои символы).
    const laneIndexes = alreadyRecordedToday
      ? await this.laneIndexesFor(date, cfg.tranches)
      : laneRets.map((r, lane) =>
          r == null ? null : (prev.lanes[lane] ?? 1) * (1 + r),
        );

    if (!alreadyRecordedToday) {
      if (dailyRet == null && baskets.length > 0) {
        await this.audit.log('warn', 'shadow_return_unavailable', {
          basketCount: baskets.length,
          date: date.toISOString().slice(0, 10),
        });
      }
      // Пропуск ПО ЛЕЙНУ — отдельное событие: по одной общей записи не видно,
      // чья кривая осталась без дня, а фильтр этого лейна решает именно по ней.
      for (const b of baskets) {
        if (b.lane < 0 || b.lane >= laneRets.length) continue;
        if (laneRets[b.lane] != null) continue;
        await this.audit.log('warn', 'shadow_return_unavailable', {
          lane: b.lane,
          basketCount: baskets.length,
          date: date.toISOString().slice(0, 10),
        });
      }
    }

    // Обновление корзины — ПОСЛЕ расчёта ретёрна: сегодняшний ретёрн относится
    // к корзине, которую держали вчера (иначе появился бы lookahead).
    const newest = baskets[baskets.length - 1] ?? null;
    const due =
      cfg.tranches > 1
        ? // Абсолютная сетка: не копит дрейф округления 14/3 (см. isTrancheRebalanceDay).
          // Пока буфер не полон, новую корзину заводим сразу — иначе первые
          // недели портфель стоит одной фазой, ровно той ставкой, от которой уходим.
          baskets.length < cfg.tranches ||
          isTrancheRebalanceDay(asOfMs, cfg.rebalanceDays, cfg.tranches)
        : newest == null ||
          asOfMs >= utcDayStart(newest.atMs) + cfg.rebalanceDays * DAY_MS;
    // Одну и ту же корзину за один день дважды не заводим (повторный тик).
    const alreadyToday = newest != null && utcDayStart(newest.atMs) === asOfMs;
    if (due && !alreadyToday) {
      const ranked = this.signal.rank(closes, asOfMs, cfg.lookbackDays);
      // Ранг по огрызку универсума даёт ДРУГУЮ корзину, а держать её потом две
      // недели. Пока цен не хватает, лучше оставить прежнюю и попробовать
      // завтра: смещение расписания на день стоит дешевле подмены состава.
      const enough =
        ranked.length >= Math.ceil(cfg.universe.length * LEG_MIN_COVERAGE) &&
        ranked.length >= 6;
      if (enough) {
        const k = Math.max(1, Math.floor(ranked.length * cfg.quantile));
        const nextLongs = ranked.slice(0, k).map((r) => r.symbol);
        const nextShorts = ranked.slice(-k).map((r) => r.symbol);
        // Оборот считается против ВЫТЕСНЯЕМОЙ корзины: заменяются именно её
        // позиции, остальные транши в этот день не трогаются. И делится на
        // число траншей — новая корзина занимает лишь 1/N портфеля.
        const evicted =
          baskets.length >= cfg.tranches ? (baskets[0] ?? null) : null;
        const changed =
          nextLongs.filter((s) => !(evicted?.longs ?? []).includes(s)).length +
          nextShorts.filter((s) => !(evicted?.shorts ?? []).includes(s)).length;
        const denom = nextLongs.length + nextShorts.length;
        // Общая кривая платит 1/N: меняется одна корзина из N.
        const laneCost =
          denom > 0 ? (changed / denom) * 2 * (cfg.takerFeePercent / 100) : 0;
        const cost = laneCost / Math.max(1, cfg.tranches);
        const next = evicted ? baskets.slice(1) : [...baskets];
        // Новая корзина занимает СЛОТ вытесненной — и её номер лейна тоже:
        // кривая транша обязана быть непрерывной, иначе crash-фильтр этого лейна
        // каждые две недели начинал бы историю заново. Пока буфер не полон —
        // очередной свободный номер.
        const lane =
          evicted?.lane ??
          nextFreeLane(
            baskets.map((b) => b.lane),
            cfg.tranches,
          );
        next.push({
          longs: nextLongs,
          shorts: nextShorts,
          atMs: asOfMs,
          lane,
        });
        // А вот ЛЕЙН платит полную ставку: внутри него заменяется вся корзина.
        // Сохранить тут 1/N значило бы систематически завышать кривые лейнов —
        // фильтр решал бы по прикрашенному ряду (та же природа, что у F8 и HR-M8).
        //
        // Долги ОСТАЛЬНЫХ лейнов, списанные сегодняшним ретёрном, гасим здесь
        // же, а не только в ветке «ребаланса нет»: на прогреве буфера корзины
        // заводятся день за днём, тик попадает сюда несколько дней подряд, и
        // без этого лейн 0 платил бы свою комиссию столько раз, сколько дней
        // шёл прогрев. Заниженная кривая для фильтра — та же ошибка, что и
        // завышенная, только со знаком минус.
        const nextLanePending = lanePending.map((c, l) =>
          c !== 0 && laneRets[l] != null ? 0 : c,
        );
        nextLanePending[lane] = laneCost;
        await this.saveBaskets(next, cfg.tranches, date, cost, nextLanePending);
      } else {
        await this.audit.log('warn', 'prices_incomplete', {
          stage: 'shadow_basket',
          ranked: ranked.length,
          universe: cfg.universe.length,
        });
      }
    } else {
      // Комиссия уже вычтена из сегодняшнего ретёрна — второй раз не берём.
      // Если ретёрна не было, вычета тоже не было: долг оставляем на завтра.
      // У лейнов тот же счёт, но полейнно: у одного транша ретёрн может быть,
      // а у соседнего — нет.
      const clearedLanes = lanePending.map((c, lane) =>
        c !== 0 && laneRets[lane] != null ? 0 : c,
      );
      const laneDebtChanged = clearedLanes.some(
        (c, lane) => c !== lanePending[lane],
      );
      if ((pendingCost !== 0 && dailyRet != null) || laneDebtChanged) {
        await this.saveShadowPendingCost(
          pendingCost !== 0 && dailyRet != null ? 0 : pendingCost,
          clearedLanes,
        );
      }
    }

    const series = await this.strategyIndexSeries(cfg.equityMaDays);
    const withToday =
      alreadyRecordedToday || index == null ? series : [...series, index];
    // Серии лейнов — по тому же правилу: сегодняшняя точка добавляется,
    // только если посчитана именно сейчас (при повторном тике она уже в БД).
    const laneStored = await this.laneIndexSeries(
      cfg.equityMaDays,
      cfg.tranches,
    );
    const laneSeries = laneStored.map((s, lane) => {
      const today = laneIndexes[lane];
      return alreadyRecordedToday || today == null ? s : [...s, today];
    });
    return { index, series: withToday, laneIndexes, laneSeries };
  }

  /**
   * Долларно-нейтральный ретёрн ОДНОЙ корзины за день `dayMs` (от закрытия
   * предыдущего дня к закрытию этого). null — данных не хватило хотя бы по
   * одной ноге (HR-M8, «нет данных ≠ ноль»).
   *
   * Это и есть сырой ретёрн ЛЕЙНА: по нему живёт кривая транша, по которой
   * решает его crash-фильтр.
   */
  private basketDailyReturn(
    closes: Map<string, Map<number, number>>,
    basket: StoredBasket,
    dayMs: number,
  ): number | null {
    const prevDayMs = dayMs - DAY_MS;
    const legReturn = (symbols: string[]): number | null => {
      let sum = 0;
      let n = 0;
      for (const symbol of symbols) {
        const byDay = closes.get(symbol);
        const now = byDay?.get(dayMs);
        const past = byDay?.get(prevDayMs);
        if (now == null || past == null || past <= 0) continue;
        sum += now / past - 1;
        n += 1;
      }
      // Ретёрн по паре доехавших имён — не ретёрн корзины. Ниже порога покрытия
      // честнее сказать «не знаю», чем подставить число, которое выглядит как
      // измерение.
      return n >= Math.ceil(symbols.length * LEG_MIN_COVERAGE) && n > 0
        ? sum / n
        : null;
    };

    const lr = legReturn(basket.longs);
    const sr = legReturn(basket.shorts);
    if (lr == null || sr == null) return null;
    return 0.5 * lr - 0.5 * sr;
  }

  /**
   * То же, усреднённое по ВСЕМ переданным корзинам (транши весят поровну —
   * HR-M9) — это общая кривая `strategyIndex`, на которой держатся отчёты и
   * сверка форварда. null у любой корзины делает null весь день: среднее по
   * оставшимся молча поменяло бы вес транша.
   */
  private basketsDailyReturn(
    closes: Map<string, Map<number, number>>,
    baskets: StoredBasket[],
    dayMs: number,
  ): number | null {
    let sum = 0;
    let covered = 0;
    for (const b of baskets) {
      const r = this.basketDailyReturn(closes, b, dayMs);
      if (r == null) return null;
      sum += r;
      covered += 1;
    }
    return covered > 0 ? sum / covered : null;
  }

  /**
   * Дозаполнение пропущенных дней теневой кривой (HR-M8). День без цен пишется
   * с `strategyIndex = null`; без дозаполнения его ретёрн терялся навсегда:
   * следующий тик цеплял свой ретёрн к последнему непустому индексу, и день, в
   * который рынок двигался, выпадал из входа crash-фильтра. Окно `loadDailyCloses`
   * (lookback + 5 дней) содержит обе даты пропуска, поэтому ретёрн считается
   * постфактум — по корзинам, которые держались в тот день (`atMs` строго раньше
   * дня: корзина, заведённая в сам день пропуска, его ретёрн ещё не несла).
   * Вытесненную в тот день корзину буфер уже не хранит — среднее берётся по
   * оставшимся, и событие фиксирует `basketCount`. Комиссия смены корзины
   * (`shadowPendingCost`) сюда не входит: долг гасится первым живым ретёрном тика,
   * как и раньше.
   *
   * Пропуски — подряд идущие пустые точки сразу после последнего непустого индекса,
   * заполняются цепочкой по возрастанию даты. Первый невосстановимый день обрывает
   * цепочку: заполнить следующий через дыру нельзя. Первая точка кривой пуста по
   * замыслу (индекс стартует с 1.0 со следующего дня) — без непустого индекса перед
   * ней дозаполнять нечего.
   *
   * Возвращает последний известный индекс после дозаполнения — то, к чему цепляется
   * сегодняшний ретёрн.
   */
  private async backfillShadowGaps(
    closes: Map<string, Map<number, number>>,
    baskets: StoredBasket[],
    todayMs: number,
    tranches: number,
  ): Promise<{ index: number | null; lanes: (number | null)[] }> {
    const rows = await this.drizzle.db
      .select({
        id: strategyEquityDaily.id,
        date: strategyEquityDaily.date,
        strategyIndex: strategyEquityDaily.strategyIndex,
        laneIndexes: strategyEquityDaily.laneIndexes,
      })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(SHADOW_BACKFILL_MAX_ROWS);

    const gapRows = new Map<number, string>();
    // Лейн мог пропустить день, когда остальные его не пропускали (у каждого
    // свои символы), поэтому последнее известное значение ищется ПО КАЖДОМУ
    // лейну отдельно, а не по одной общей строке.
    const lanes = new Array<number | null>(Math.max(0, tranches)).fill(null);
    let index: number | null = null;
    let knownDayMs = todayMs;
    for (const r of rows) {
      const dayMs = utcDayStart(r.date.getTime());
      if (dayMs >= todayMs) continue;
      const rowLanes = asIndexVector(r.laneIndexes, tranches);
      for (let lane = 0; lane < lanes.length; lane += 1) {
        if (lanes[lane] == null) lanes[lane] = rowLanes[lane];
      }
      if (r.strategyIndex != null) {
        index = r.strategyIndex;
        knownDayMs = dayMs;
        break;
      }
      gapRows.set(dayMs, r.id);
    }
    if (index == null) return { index: null, lanes };

    // Дыра — это КАЖДЫЙ календарный день между последним известным индексом и
    // сегодняшним, а не только строка с пустым индексом: тик, не узнавший
    // эквити (rate-limit биржи), строку не пишет вовсе (HR-M8). Пропусти такой
    // день — и его ретёрн навсегда выпадет из кривой фильтра (15.10.2026:
    // теневой индекс завышен на 1.2% относительно оракула).
    const gaps: Array<{ id: string | null; dayMs: number }> = [];
    for (let d = knownDayMs + DAY_MS; d < todayMs; d += DAY_MS) {
      gaps.push({ id: gapRows.get(d) ?? null, dayMs: d });
    }

    for (const gap of gaps) {
      const held = baskets.filter((b) => utcDayStart(b.atMs) < gap.dayMs);
      const ret =
        held.length > 0
          ? this.basketsDailyReturn(closes, held, gap.dayMs)
          : null;
      if (ret == null) break;
      index = index * (1 + ret);
      // Лейны дозаполняются тем же ретёрном своей корзины; лейн, по
      // которому данных нет, остаётся `null` в строке и тянет своё последнее
      // значение дальше — нуля в кривой не появляется нигде (HR-M8).
      const gapLanes = new Array<number | null>(lanes.length).fill(null);
      for (const b of held) {
        if (b.lane < 0 || b.lane >= lanes.length) continue;
        const laneRet = this.basketDailyReturn(closes, b, gap.dayMs);
        if (laneRet == null) continue;
        const base = lanes[b.lane] ?? 1;
        gapLanes[b.lane] = base * (1 + laneRet);
        lanes[b.lane] = gapLanes[b.lane];
      }
      // Строки нет — ретёрн дня входит в цепочку, но точку не создаём: эквити
      // счёта за тот день неизвестна, а выдумать её — нарушить HR-M8.
      if (gap.id != null) {
        await this.drizzle.db
          .update(strategyEquityDaily)
          .set({ strategyIndex: index, laneIndexes: gapLanes })
          .where(eq(strategyEquityDaily.id, gap.id));
      }
      await this.audit.log('info', 'shadow_return_backfilled', {
        date: new Date(gap.dayMs).toISOString().slice(0, 10),
        persisted: gap.id != null,
        dailyRet: ret,
        basketCount: held.length,
        strategyIndex: index,
        lanes: gapLanes
          .map((x, lane) => (x == null ? null : lane))
          .filter((lane): lane is number => lane != null),
      });
    }
    return { index, lanes };
  }

  /**
   * F4 — точка TWR-кривой: дневной ретёрн считается ПОСЛЕ вычета денежного
   * потока за день (`(E_t − ΔC_t)/E_{t−1} − 1`). Без этого пополнение банка
   * выглядит как скачок эквити (пик завышается, а фильтр/breaker врут), а
   * вывод больше лимита просадки мгновенно дёргает circuit breaker.
   */
  private async computeTwrPoint(
    equityUsdt: number,
  ): Promise<{ index: number; netContributedUsdt: number }> {
    const summary = await this.capital.getSummary();
    const netContributedUsdt = summary.netContributedUsdt;
    const prev = await this.drizzle.db
      .select({
        equityUsdt: strategyEquityDaily.equityUsdt,
        netContributedUsdt: strategyEquityDaily.netContributedUsdt,
        twrIndex: strategyEquityDaily.twrIndex,
      })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (prev == null || prev.twrIndex == null || prev.equityUsdt <= 0) {
      return { index: 1, netContributedUsdt };
    }
    const flowUsdt =
      netContributedUsdt - (prev.netContributedUsdt ?? netContributedUsdt);
    return {
      index: twrStep({
        prevEquityUsdt: prev.equityUsdt,
        prevIndex: prev.twrIndex,
        equityUsdt,
        flowUsdt,
      }),
      netContributedUsdt,
    };
  }

  /**
   * Фаза 6.1 — начисление фандинга по открытым позициям. MEXC отдаёт только
   * ТЕКУЩУЮ ставку, поэтому за прошедшие 8-часовые периоды начисляем по ней:
   * для отчётности и бумажного P&L этого достаточно (BT-1: суммарный эффект
   * ~0.3 п.п./год), а в LIVE истина всё равно приходит с биржи в `getAssets()`.
   *
   * Знак: rate > 0 — ЛОНГ платит шорту.
   */
  private async accrueFunding(): Promise<void> {
    const rows = await this.drizzle.db
      .select()
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    if (rows.length === 0) return;

    const now = Date.now();
    for (const row of rows) {
      const since = (row.lastFundingAt ?? row.openedAt).getTime();
      const periods = Math.floor((now - since) / FUNDING_INTERVAL_MS);
      if (periods <= 0) continue;
      const res = await this.futures.getFundingRate(row.symbol);
      await sleep(PUBLIC_REQUEST_GAP_MS);
      if (!res.ok) {
        this.log.warn(`funding rate ${row.symbol}: ${res.error}`);
        continue;
      }
      const dir = row.side === 'long' ? -1 : 1;
      const amount = dir * res.rate * row.notionalUsdt * periods;
      await this.drizzle.db
        .update(futuresPosition)
        .set({
          fundingCollectedUsdt: (row.fundingCollectedUsdt ?? 0) + amount,
          lastFundingAt: new Date(since + periods * FUNDING_INTERVAL_MS),
          updatedAt: new Date(),
        })
        .where(eq(futuresPosition.id, row.id));
      await this.audit.log('info', 'funding_accrued', {
        symbol: row.symbol,
        side: row.side,
        rate: res.rate,
        periods,
        amountUsdt: round2(amount),
      });
    }
  }

  /**
   * Фаза 6.2 — алерт при приближении цены к ликвидации. При плече ≤3× и
   * долларной нейтральности риск низкий, но «низкий» не значит «нулевой»:
   * ликвидация одной ноги ломает нейтральность портфеля (HR-M3), поэтому о
   * приближении надо узнавать до, а не после.
   */
  private async checkLiquidationDistance(): Promise<void> {
    const alertPercent =
      this.config.get<number>('momentum.liquidationAlertPercent') ?? 0;
    if (alertPercent <= 0) return;
    const rows = await this.drizzle.db
      .select()
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    for (const row of rows) {
      if (row.liquidationPrice == null || row.liquidationPrice <= 0) continue;
      const res = await this.futures.getTicker(row.symbol);
      await sleep(PUBLIC_REQUEST_GAP_MS);
      if (!res.ok) continue;
      const mark = res.ticker.fairPrice || res.ticker.lastPrice;
      if (mark <= 0) continue;
      const distancePercent =
        (Math.abs(mark - row.liquidationPrice) / mark) * 100;
      if (distancePercent > alertPercent) continue;
      await this.audit.log('error', 'liquidation_warning', {
        symbol: row.symbol,
        side: row.side,
        markPrice: mark,
        liquidationPrice: row.liquidationPrice,
        distancePercent: round2(distancePercent),
        thresholdPercent: alertPercent,
      });
    }
  }

  /**
   * F2 — ежедневная доводка недособранного портфеля. Упавший ордер оставляет
   * интент в `failed`, идемпотентный ключ `rebal:{день}:…` блокирует повтор в
   * тот же день, а `nextRebalanceAt` уже сдвинут — без доводки нога отсутствует
   * до следующего ребаланса, и портфель две недели не долларно-нейтрален.
   *
   * Доводим к ПОСЛЕДНЕМУ целевому портфелю из `rebalanceLog`, а не к свежему
   * рангу: пересчитывать корзину ежедневно — это уже другая стратегия (оборот
   * выше валидированного, HR-M1). Открываем только полностью отсутствующие
   * ноги; размеры существующих не трогаем, иначе каждый день шли бы ордера
   * подравнивания на копейки.
   */
  async topUpPortfolio(): Promise<OrderPlan[]> {
    const cfg = this.momentumConfig();
    const last = await this.drizzle.db
      .select()
      .from(rebalanceLog)
      .orderBy(desc(rebalanceLog.ts))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (last == null || !last.filterInMarket) return [];

    const targetLongs = asSymbolList(last.targetLongs);
    const targetShorts = asSymbolList(last.targetShorts);
    const legCount = targetLongs.length + targetShorts.length;
    if (legCount === 0 || last.grossExposureUsdt <= 0) return [];

    const current = await this.loadCurrentPositions();
    const held = new Set(
      current.filter((p) => p.contracts > 0).map((p) => p.symbol),
    );
    const missing: Array<{ symbol: string; side: 'long' | 'short' }> = [
      ...targetLongs.map((symbol) => ({ symbol, side: 'long' as const })),
      ...targetShorts.map((symbol) => ({ symbol, side: 'short' as const })),
    ].filter((leg) => !held.has(leg.symbol));
    if (missing.length === 0) return [];

    const symbols = missing.map((l) => l.symbol);
    const details = await this.loadDetails(symbols);
    const marks = await this.loadMarks(symbols);
    // Нотионал ноги берём из ТОЙ ЖЕ цели, что строил ребаланс, отмасштабировав
    // её на зафиксированный тогда гросс: так доводка не «переоценивает»
    // портфель по текущей эквити. Делить гросс на число ног поровну нельзя —
    // при траншах нетто-ноги неравные (символ может входить в одну корзину из
    // трёх или во все три), и равная нарезка сломала бы нейтральность (HR-M9).
    const baskets = this.readBaskets(await this.readBotState());
    // Пропорции ног зависят от ВЕКТОРА экспозиций: транш в кэше даёт в нетто
    // меньше, и с единичным вектором доводка добрала бы ногу не того размера.
    // Гросс на масштаб экспозиций НЕ делим: иначе уход одного лейна в кэш
    // РАЗДУЛ бы ноги остальных, лишь бы суммарный гросс остался прежним. При
    // полной экспозиции всех лейнов это ровно прежний расчёт.
    const laneExposure = await this.laneExposuresForToday(cfg);
    if (!laneExposure.some((e) => e > 0)) return [];
    const intended = this.portfolio.buildFromBaskets(
      baskets,
      last.grossExposureUsdt,
      basketExposures(baskets, laneExposure),
      {
        quantile: cfg.quantile,
        grossExposure: 1,
        minLegNotionalUsdt: cfg.minLegNotionalUsdt,
      },
    );
    const notionalBySymbol = new Map(
      intended.legs.map((l) => [l.symbol, l.notionalUsdt]),
    );

    const plans: OrderPlan[] = [];
    for (const leg of missing) {
      const detail = details.get(leg.symbol);
      const price = marks.get(leg.symbol);
      if (!detail || !price || price <= 0) continue;
      // Ноги нет в текущей цели — корзина уже сменилась, добирать нечего.
      const perLeg = notionalBySymbol.get(leg.symbol);
      if (perLeg == null || perLeg < cfg.minLegNotionalUsdt) continue;
      const contracts = contractsFor(perLeg, price, detail);
      if (contracts < detail.minVol) continue;
      plans.push({
        symbol: leg.symbol,
        side: leg.side,
        action: 'open',
        contracts,
      });
    }
    if (plans.length === 0) return [];

    const dayKey = `topup:${new Date(lastCompletedUtcDay()).toISOString().slice(0, 10)}`;
    for (const plan of plans) {
      await this.executePlan(plan, cfg, details, marks, dayKey);
    }
    await this.audit.log('warn', 'portfolio_topped_up', {
      legs: plans.length,
      missing: missing.length,
    });
    return plans;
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

    let price = marks.get(plan.symbol) ?? 0;
    // F5: символ мог выпасть из MOM_UNIVERSE или из ответа биржи между diff()
    // и исполнением — тогда marks его не содержит. Без этой подстраховки
    // recordClose получил бы price=0 и записал бы фиктивный PnL размером со
    // весь нотионал позиции (лонг — «убыток», шорт — «прибыль»), исказив
    // realized PnL и способный ложно дёрнуть circuit breaker.
    if (plan.action === 'close' && price <= 0) {
      const ticker = await this.futures.getTicker(plan.symbol);
      if (ticker.ok) {
        price = ticker.ticker.fairPrice || ticker.ticker.lastPrice;
      }
    }
    const detail = details.get(plan.symbol);
    if (plan.action === 'open') {
      await this.recordOpen(plan, price, detail, leverage);
    } else if (price > 0) {
      await this.recordClose(plan, price, detail, cfg.takerFeePercent);
    } else {
      await this.closePositionWithoutMark(plan);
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
    // Комиссия обеих сторон round-trip: модель бэктеста берёт 2×cost на
    // изменённую ногу (backtest/momentum-core.ts::simulateCore), а здесь она
    // разнесена на открытие/закрытие — та же ставка удерживается дважды (F1).
    const fees = (notionalClosed * takerFeePercent * 2) / 100;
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

  /**
   * Закрытие без достоверной марк-цены (F5): фиксируем факт закрытия в
   * локальной таблице, но НЕ трогаем realizedPnlUsdt — записать псевдо-PnL по
   * price=0 хуже, чем не записать его вовсе. Аудит-событие отдельное от
   * `position_closed`, чтобы такие случаи не терялись в общем потоке.
   */
  private async closePositionWithoutMark(plan: OrderPlan): Promise<void> {
    const row = await this.openPositionRow(plan.symbol);
    const now = new Date();
    if (row) {
      const remaining = row.contracts - Math.min(plan.contracts, row.contracts);
      if (remaining > 0) {
        await this.drizzle.db
          .update(futuresPosition)
          .set({ contracts: remaining, updatedAt: now })
          .where(eq(futuresPosition.id, row.id));
      } else {
        await this.drizzle.db
          .update(futuresPosition)
          .set({
            status: 'closed',
            contracts: 0,
            closedAt: now,
            updatedAt: now,
          })
          .where(eq(futuresPosition.id, row.id));
      }
    }
    await this.audit.log('error', 'position_closed_no_price', {
      symbol: plan.symbol,
      side: plan.side,
      contracts: plan.contracts,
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
      tranches: Math.max(1, this.config.get<number>('momentum.tranches') ?? 3),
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
   *
   * `expectedUsdt = null` — цены пришли не по всем ногам (HR-M8): эквити
   * недоступна, точка кривой не пишется. Частичная сумма выглядела бы как
   * однодневный провал TWR и могла бы дёрнуть circuit breaker.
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
    return snap.expectedUsdt != null && snap.expectedUsdt > 0
      ? snap.expectedUsdt
      : null;
  }

  /**
   * Серия СЫРОЙ кривой стратегии (последние `maLen` точек, по возрастанию
   * даты) — вход crash-фильтра (F8). Точки без индекса (записанные до введения
   * теневой кривой) отбрасываются: смешивать индекс с USDT-эквити в одном окне
   * SMA нельзя, а короткая серия штатно даёт полную экспозицию.
   */
  private async strategyIndexSeries(maLen: number): Promise<number[]> {
    const rows = await this.drizzle.db
      .select({ strategyIndex: strategyEquityDaily.strategyIndex })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(Math.max(1, maLen));
    return rows
      .map((r) => r.strategyIndex)
      .filter((x): x is number => x != null)
      .reverse();
  }

  /**
   * Серии сырых кривых ЛЕЙНОВ (последние `maLen` точек каждой, по
   * возрастанию даты) — вход пер-траншевого crash-фильтра. Пропуски (`null`)
   * отбрасываются ПО КАЖДОМУ ЛЕЙНУ ОТДЕЛЬНО: у лейнов свои символы, и день
   * без цен у одного не обязан быть пропуском у соседа. Короткая серия штатно
   * даёт полную экспозицию, как и у общей кривой (`strategyIndexSeries`).
   */
  private async laneIndexSeries(
    maLen: number,
    tranches: number,
  ): Promise<number[][]> {
    const rows = await this.drizzle.db
      .select({ laneIndexes: strategyEquityDaily.laneIndexes })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(Math.max(1, maLen));
    const out = Array.from(
      { length: Math.max(1, tranches) },
      () => [] as number[],
    );
    for (const row of [...rows].reverse()) {
      const point = asIndexVector(row.laneIndexes, out.length);
      for (let lane = 0; lane < out.length; lane += 1) {
        const x = point[lane];
        if (x != null) out[lane].push(x);
      }
    }
    return out;
  }

  /** Индексы лейнов за конкретный день (повторный тик не пересчитывает кривые). */
  private async laneIndexesFor(
    date: Date,
    tranches: number,
  ): Promise<(number | null)[]> {
    const row = await this.drizzle.db
      .select({ laneIndexes: strategyEquityDaily.laneIndexes })
      .from(strategyEquityDaily)
      .where(eq(strategyEquityDaily.date, date))
      .limit(1)
      .then((r) => r[0] ?? null);
    return asIndexVector(row?.laneIndexes, tranches);
  }

  /** Индекс за конкретный день (повторный тик читает уже записанное, F6). */
  private async strategyIndexFor(date: Date): Promise<number | null> {
    const row = await this.drizzle.db
      .select({ strategyIndex: strategyEquityDaily.strategyIndex })
      .from(strategyEquityDaily)
      .where(eq(strategyEquityDaily.date, date))
      .limit(1)
      .then((r) => r[0] ?? null);
    return row?.strategyIndex ?? null;
  }

  /**
   * Кольцевой буфер корзин (HR-M9). Читается ОДНИМ местом и служит источником
   * состава и для целевого портфеля, и для теневой кривой.
   *
   * Деградация до legacy-пары `shadowLongs/shadowShorts` обязательна: на живой
   * БД колонка `baskets` появляется пустой, и без этого первый же тик после
   * апгрейда увидел бы «корзин нет», построил пустой портфель и закрыл всё.
   */
  private readBaskets(state: BotStateRow | null): StoredBasket[] {
    const raw = state?.baskets;
    if (Array.isArray(raw)) {
      const out: Array<Omit<StoredBasket, 'lane'> & { lane: number | null }> =
        [];
      for (const item of raw) {
        if (item == null || typeof item !== 'object') continue;
        const b = item as Record<string, unknown>;
        const longs = asSymbolList(b.longs);
        const shorts = asSymbolList(b.shorts);
        const atMs = typeof b.atMs === 'number' ? b.atMs : 0;
        const lane = typeof b.lane === 'number' ? b.lane : null;
        if (longs.length > 0 && shorts.length > 0)
          out.push({ longs, shorts, atMs, lane });
      }
      if (out.length > 0) {
        out.sort((a, b) => a.atMs - b.atMs);
        // Буфер старого формата номеров лейнов не хранит: раздаём их по
        // возрасту корзин. Формула «j mod N по гриду» здесь не годится: на
        // прогреве корзины заводятся подряд, и два соседних дня дают один
        // и тот же j — два разных транша получили бы один номер и одну кривую.
        // Для parity важна СТАБИЛЬНОСТЬ номера за слотом, а не его значение.
        return out.map((b, i) => ({
          longs: b.longs,
          shorts: b.shorts,
          atMs: b.atMs,
          lane: b.lane ?? i,
        }));
      }
    }
    const longs = asSymbolList(state?.shadowLongs);
    const shorts = asSymbolList(state?.shadowShorts);
    if (longs.length === 0 || shorts.length === 0) return [];
    return [
      {
        longs,
        shorts,
        atMs: state?.shadowBasketAt?.getTime() ?? 0,
        lane: 0,
      },
    ];
  }

  /** Записать буфер, обрезав до `tranches` самых свежих корзин. */
  private async saveBaskets(
    baskets: StoredBasket[],
    tranches: number,
    at: Date,
    pendingCost: number,
    lanePendingCost: number[],
  ): Promise<void> {
    const kept = baskets.slice(-Math.max(1, tranches));
    const newest = kept[kept.length - 1];
    await this.drizzle.db
      .update(botState)
      .set({
        baskets: kept,
        // Legacy-пару держим в актуальном состоянии ради отчётов и отката на
        // предыдущую версию образа: она показывает САМУЮ СВЕЖУЮ корзину.
        shadowLongs: newest.longs,
        shadowShorts: newest.shorts,
        shadowBasketAt: at,
        shadowPendingCost: pendingCost,
        lanePendingCost,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, 'default'));
  }

  private async saveShadowBasket(
    longs: string[],
    shorts: string[],
    at: Date,
    pendingCost: number,
  ): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({
        shadowLongs: longs,
        shadowShorts: shorts,
        shadowBasketAt: at,
        shadowPendingCost: pendingCost,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, 'default'));
  }

  private async saveShadowPendingCost(
    cost: number,
    lanePendingCost: number[],
  ): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({
        shadowPendingCost: cost,
        lanePendingCost,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, 'default'));
  }

  /** Есть ли уже точка кривой за эту дату (F6: признак повторного тика). */
  /** Записал ли дневной тик точку кривой за последний завершённый день UTC. */
  async hasEquityPointForLastDay(): Promise<boolean> {
    return this.hasEquityPointFor(new Date(lastCompletedUtcDay()));
  }

  private async hasEquityPointFor(date: Date): Promise<boolean> {
    const row = await this.drizzle.db
      .select({ id: strategyEquityDaily.id })
      .from(strategyEquityDaily)
      .where(eq(strategyEquityDaily.date, date))
      .limit(1)
      .then((r) => r[0] ?? null);
    return row != null;
  }

  /**
   * Экспозиции лейнов на сегодня по УЖЕ записанным кривым (без сегодняшней
   * точки) — ровно то, что делает бэктест: решение по данным до вчера.
   * Дневной тик считает этот же вектор сам (у него уже есть сегодняшняя точка),
   * а сюда ходят его потребители — ребаланс и пересайз под банк.
   */
  private async laneExposuresForToday(cfg: MomentumConfig): Promise<number[]> {
    const laneSeries = await this.laneIndexSeries(
      cfg.equityMaDays,
      cfg.tranches,
    );
    const blended = await this.strategyIndexSeries(cfg.equityMaDays);
    return this.laneExposures(laneSeries, blended, cfg).exposures;
  }

  /**
   * Решение crash-фильтра по КАЖДОМУ лейну — ЕДИНСТВЕННОЕ место, где оно
   * принимается (HR-M4).
   *
   * `degraded` — кривых лейнов ещё нет ни у одного транша (база младше
   * перехода на лейн-фильтр или бэкфилл ещё не прошёл), и решение принято
   * по ОБЩЕЙ кривой — прежнее поведение на один множитель. Без этой деградации
   * пустые лейн-кривые дали бы всем лейнам экспозицию 1, то есть молча
   * ВЫКЛЮЧИЛИ бы crash-фильтр на всё окно SMA после деплоя (HR-4: защита не
   * выключается никогда). Как только хотя бы у одного лейна набралось окно,
   * решают сами лейны: молодой сосед штатно получает 1, как на старте кривой.
   */
  private laneExposures(
    laneSeries: number[][],
    blended: number[],
    cfg: MomentumConfig,
  ): { exposures: number[]; degraded: boolean } {
    const ready = laneSeries.some((s) => s.length >= cfg.equityMaDays);
    if (ready) {
      return {
        exposures: laneSeries.map((s) =>
          this.crashFilter.exposureForToday(
            s,
            cfg.equityMaDays,
            cfg.filterFloor,
          ),
        ),
        degraded: false,
      };
    }
    const fallback = this.crashFilter.exposureForToday(
      blended,
      cfg.equityMaDays,
      cfg.filterFloor,
    );
    return {
      exposures: new Array<number>(
        Math.max(1, laneSeries.length || cfg.tranches),
      ).fill(fallback),
      // Короткая ОБЩАЯ кривая — штатный старт с нуля, а не потеря фильтра.
      degraded: blended.length >= cfg.equityMaDays,
    };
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

    const pass = async (symbols: string[]): Promise<string[]> => {
      const failed: string[] = [];
      for (const symbol of symbols) {
        const res = await this.futures.getKlines(symbol, '1d', need);
        await sleep(PUBLIC_REQUEST_GAP_MS);
        if (!res.ok) {
          this.log.warn(`klines ${symbol}: ${res.error}`);
          failed.push(symbol);
          continue;
        }
        const byDay = new Map<number, number>();
        for (const c of res.candles) {
          byDay.set(utcDayStart(c.openTime), c.close);
        }
        // Ответ пришёл, но разобрать нечего — повторять бессмысленно (молодой
        // листинг, делистинг). Ретраим только несостоявшийся запрос.
        if (byDay.size > 0) out.set(symbol, byDay);
        else this.log.warn(`klines ${symbol}: свечи не разобраны`);
      }
      return failed;
    };

    // Пропущенный символ — не мелочь: `updateShadowCurve` считает ретёрн ноги по
    // тем символам, что доехали, а если не доехал ни один — записывает 0% за
    // день. Это не «нет данных», а ложное «рынок не двигался», и в просадке оно
    // систематически завышает кривую, по которой решает crash-фильтр.
    // Поэтому пропущенные добираем, пережидая паузу rate-limit.
    let missing = await pass(cfg.universe);
    for (
      let attempt = 0;
      attempt < KLINE_RETRY_PASSES && missing.length;
      attempt += 1
    ) {
      const cooldown = this.futures.rateLimitCooldownMs();
      await sleep(cooldown > 0 ? cooldown + 1_000 : KLINE_RETRY_DELAY_MS);
      missing = await pass(missing);
    }

    if (missing.length > 0) {
      await this.audit.log('warn', 'prices_incomplete', {
        missing,
        requested: cfg.universe.length,
        loaded: out.size,
      });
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

  /**
   * Цены для внепланового закрытия (кривой истории под рукой нет). Одним
   * пакетным запросом, а не циклом по символам: это путь аварийного выхода
   * (флип фильтра, circuit breaker), и поймать здесь code 510 значит закрыть
   * половину портфеля без цены через `closePositionWithoutMark` — то есть
   * потерять учёт P&L ровно в тот момент, когда он важнее всего.
   */
  private async loadMarks(symbols: string[]): Promise<Map<string, number>> {
    const marks = new Map<string, number>();
    const res = await this.futures.getTickers(symbols);
    if (!res.ok) {
      this.log.warn(`tickers пачкой: ${res.error}`);
      return marks;
    }
    for (const [symbol, t] of res.tickers) {
      marks.set(symbol, t.fairPrice || t.lastPrice);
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
    laneFilterInMarket: boolean[],
  ): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({
        filterInMarket: inMarket,
        lastEquityMa: equityMa,
        laneFilterInMarket,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, 'default'));
  }

  private async scheduleNextRebalance(cfg: MomentumConfig): Promise<void> {
    // Якорим на границу суток UTC, а не на момент завершения тика (F3): если
    // ребаланс однажды выполнится дольше минуты (rate-limit, пауза 60с при
    // code 510), Date.now() уедет за окно isRebalanceDue и каденция расползётся
    // 14 → 15 дней навсегда. utcDayStart всегда даёт полночь текущего дня —
    // 00:05 UTC следующего расчётного дня гарантированно попадает в допуск.
    //
    // При траншах шаг короче (rebalanceDays / tranches) и берётся с той же
    // абсолютной сетки, что и обновление буфера корзин: разъедься эти два
    // расписания — портфель торговал бы состав, которого нет в теневой кривой.
    //
    // Сетка живёт в координатах `asOf` = ПОСЛЕДНИЙ ЗАВЕРШЁННЫЙ день (так её
    // проверяет updateShadowCurve и так считает оракул: ранг по close(G), сделка
    // в тот же момент). Тик, у которого asOf = G, идёт календарным днём G+1 —
    // значит и срок ребаланса обязан быть G+1, а не полночь самого G. Иначе
    // сделка исполняется на сутки РАНЬШЕ ротации буфера и торгует прежний
    // состав, а новая корзина попадает в портфель только через транш
    // (баг 2026-09-19: shadowBasketAt=09-15, rebalance_executed 09-15 и 09-19).
    const today = utcDayStart(Date.now());
    const next = new Date(
      cfg.tranches > 1
        ? nextTrancheDay(
            lastCompletedUtcDay(),
            cfg.rebalanceDays,
            cfg.tranches,
          ) + DAY_MS
        : today + cfg.rebalanceDays * DAY_MS,
    );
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

/**
 * jsonb-колонка приходит как `unknown`: и теневая корзина, и целевые списки
 * ребаланса читаются из БД, где кто угодно мог записать что угодно. Сужаем до
 * `string[]` явно, а не приведением типа — битая строка в списке символов
 * превратилась бы в запрос klines по мусорному тикеру.
 */
function asSymbolList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (x): x is string => typeof x === 'string' && x.length > 0,
  );
}

/**
 * Вектор отложенных комиссий по лейнам из jsonb. Отсутствующий элемент — 0:
 * это не измерение рынка, а накопленный долг, и его отсутствие означает ноль.
 */
function asCostVector(value: unknown, size: number): number[] {
  const out = new Array<number>(Math.max(0, size)).fill(0);
  if (!Array.isArray(value)) return out;
  for (let i = 0; i < out.length; i += 1) {
    const x: unknown = value[i];
    if (typeof x === 'number' && Number.isFinite(x)) out[i] = x;
  }
  return out;
}

/**
 * Вектор индексов лейнов из jsonb. Здесь, наоборот, пропуск остаётся `null`:
 * замена на 0 или 1 дала бы фильтру выдуманную точку кривой (HR-M8).
 */
function asIndexVector(value: unknown, size: number): (number | null)[] {
  const out = new Array<number | null>(Math.max(0, size)).fill(null);
  if (!Array.isArray(value)) return out;
  for (let i = 0; i < out.length; i += 1) {
    const x: unknown = value[i];
    if (typeof x === 'number' && Number.isFinite(x)) out[i] = x;
  }
  return out;
}

/**
 * Вектор решений фильтра по лейнам из jsonb. Отсутствующий элемент берёт значение
 * сводки `filterInMarket`: на живой БД колонка появляется пустой, и без этого
 * первый же тик после апгрейда счёл бы все лейны «вышедшими из рынка» и
 * продал портфель на ровном месте (прецедент из HR-M9 п.1).
 */
export function asFlagVector(
  value: unknown,
  size: number,
  fallback: boolean,
): boolean[] {
  const out = new Array<boolean>(Math.max(0, size)).fill(fallback);
  if (!Array.isArray(value)) return out;
  for (let i = 0; i < out.length; i += 1) {
    const x: unknown = value[i];
    if (typeof x === 'boolean') out[i] = x;
  }
  return out;
}

/**
 * Сводка вектора экспозиций — доля портфеля в рынке. Транши весят поровну
 * (HR-M9), поэтому среднее — именно тот множитель, на который уменьшился гросс.
 */
function meanExposure(laneExposure: number[]): number {
  if (laneExposure.length === 0) return 0;
  return laneExposure.reduce((s, x) => s + x, 0) / laneExposure.length;
}

/**
 * Экспозиция КАЖДОЙ корзины буфера = экспозиция её лейна (это и есть
 * «нетто по траншам с их экспозициями» из `laneFilterCore`). Корзина с номером
 * лейна вне вектора (буфер пережил смену `MOM_TRANCHES`) получает 0: своей
 * кривой у неё нет — значит, нет и crash-фильтра, а держать транш, чью просадку
 * никто не видит, значит держать его без защиты (HR-4). Самоисправляется за
 * N ротаций: `saveBaskets` обрезает буфер до `MOM_TRANCHES`.
 */
function basketExposures(
  baskets: StoredBasket[],
  laneExposure: number[],
): number[] {
  return baskets.map((b) => laneExposure[b.lane] ?? 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
