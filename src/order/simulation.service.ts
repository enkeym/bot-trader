import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import { and, asc, desc, eq, gte, lt } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import {
  MexcSpotService,
  SpotOrderFillOutcome,
  SpotTicker24hrResult,
} from '../mexc/mexc-spot.service';
import {
  applyBuyFill,
  applySellFill,
  balanceDivergenceBlocksRoundtrip,
  computePeakMarkPrice,
  computeSellQuantityRespectingMinNotional,
  effectiveTakeProfitPercent,
  floorToDecimals,
  floorToLotSize,
  isDustPosition,
  priceHitsEmergencyDrawdown,
  priceHitsStopLoss,
  priceHitsTakeProfit,
} from '../mexc/spot-roundtrip.util';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, orderIntent, type BotStateRow } from '../drizzle/schema';
import {
  RegimeService,
  type ExitIndicatorSnapshot,
} from '../strategy/regime.service';
import { SymbolScannerService } from '../strategy/symbol-scanner.service';
import { computeSymbolCooldownUntil } from '../strategy/symbol-cooldown.util';
import { RiskService } from '../risk/risk.service';
import { clampAiExitParams, nextRiskPercent } from '../risk/risk-sizing.util';
import { AiDecisionService } from '../ai/ai-decision.service';
import { DeepSeekService, type AiExitContext } from '../ai/deepseek.service';
import { CapitalService } from '../capital/capital.service';
import { parseSpotExchangeFill } from './balance-telegram.format';
import { OrderIntentService } from './order-intent.service';
import {
  hasFreeSlot,
  normalizeMaxConcurrentPositions,
  portfolioExposureBudgetUsdt,
} from './portfolio.util';
import {
  SpotPositionService,
  SpotPositionState,
} from './spot-position.service';
import {
  buildTelegramStatsHistoryBlocks,
  fmtDurationShort,
  fmtStatsNumber,
  fmtUptimeProcess,
  TelegramStatsHistoryRow,
} from './telegram-trading-report.format';

export type SpotExitKind =
  | 'take_profit'
  | 'take_profit_partial'
  | 'stop_loss'
  | 'emergency_drawdown'
  | 'trailing_stop'
  | 'time_stop'
  | 'rotation'
  | 'giveback'
  | 'ai_exit'
  | 'slippage_exit';

/**
 * Реальный Spot-ордер: ответ биржи + учётное состояние позиции.
 */
export type SpotLivePayload = {
  spot: {
    baseUrl: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    quoteOrderQty?: number;
    quantity?: number;
    baseAsset?: string;
    quoteAsset?: string;
  };
  exchangeResponse?: Record<string, unknown>;
  /** Состояние roundtrip после сделки и марк на момент решения. */
  roundtrip?: {
    trackedBtcAfter: number;
    avgEntryUsdtAfter: number;
    takeProfitPercent: number;
    markPrice: number;
    tpPriceUsdt?: number;
    tp1PriceUsdt?: number;
    tp2PriceUsdt?: number;
    slPriceUsdt?: number;
    trailingStopUsdt?: number;
    realizedPnlUsdtEstimate?: number | null;
    exitKind?: SpotExitKind;
    /** Комиссия SELL, удержанная из выручки (в quote-валюте). */
    feeUsdt?: number;
    /** Комиссия BUY, удержанная в base-монете. */
    feeBaseQty?: number;
    /** Оценка комиссии BUY в USDT (feeBaseQty × цена исполнения). */
    feeUsdtEstimate?: number;
    /** Фактическое проскальзывание входа/выхода против расчётной цены, %. */
    slippagePct?: number;
    /** Компактный снимок индикаторов на входе (для сравнения сделок между собой). */
    entrySnapshot?: {
      adx14: number;
      rsi14: number;
      atrPercent: number;
      /** Рост за окно момента (%) и отрыв от EMA20 в ATR — «насколько перегретыми вошли». */
      returnPct24h: number;
      markAboveEma20Atr: number;
      score: number;
      trend4hUp: boolean;
      btcChange24hPct: number | undefined;
    };
  };
  /** Решение AI-фильтра (если вызывался). */
  ai?: {
    consulted: boolean;
    action: 'BUY' | 'SKIP' | null;
    confidence: number | null;
    reason: string;
  };
  /** Контекст неподтверждённого ордера — для досверки на следующих тиках. */
  unreconciled?: {
    orderId: string;
    side: 'BUY' | 'SELL';
    symbol: string;
    /** План сделки — чтобы восстановить SL/TP (BUY) или завершить выход (SELL). */
    plan?: {
      markPrice?: number;
      slPercent?: number;
      tp1Percent?: number;
      tp2Percent?: number;
      exitKind?: SpotExitKind;
      isPartial?: boolean;
    };
  };
  error?: string;
  code?: number;
};

/** Результат одного тика автоторговли. */
export interface SimulationTickResult {
  ok: boolean;
  executionMode: string | undefined;
  orderCreated: boolean;
  order: {
    id: string;
    provider: string;
    side: string;
    status: string;
    payload: unknown;
  } | null;
  /** Только для тестнет-тега в сообщениях. */
  isTestnet: boolean;
  /** Тик не смог сопроводить открытую позицию (ticker/lot/balance недоступны). */
  managementFailed?: boolean;
  /**
   * Этап D: снимок «насколько перегретым вошли» — заполняется только при
   * созданном ордере. Без этих полей атрибуция входов по scanner_entered
   * восстанавливается только косвенно.
   */
  entrySetup?: {
    rsi14: number;
    markAboveEma20Atr: number;
    atrPercent: number;
    returnPct24h: number;
  };
}

const BOT_STATE_ID = 'default';

/** K6: backoff между попытками SELL после серии неудач (5 → 15 → 60 мин). */
const SELL_FAILURE_BACKOFF_MS = [300_000, 900_000, 3_600_000] as const;

/**
 * Ключевая логика roundtrip Spot: ATR-SL/TP, трейлинг, учёт комиссий, сайзинг по риску.
 */
@Injectable()
export class SimulationService {
  private readonly log = new Logger(SimulationService.name);

  /**
   * K6: подряд идущие неудачи SELL по символу (in-memory, живёт в singleton-сервисе).
   * count — сколько неудач подряд; nextAttemptAt — до этого времени SELL не пробуем
   * (backoff); alerted — Telegram-алерт по этой серии уже отправлен. Сброс при успехе.
   */
  private readonly sellFailureState = new Map<
    string,
    { count: number; nextAttemptAt: number; alerted: boolean }
  >();

  /**
   * Троттлинг tick_hold_position (in-memory, singleton): без него это событие
   * пишется на КАЖДОМ тике сопровождения (~раз в 3 мин) с почти неизменными
   * полями и составляет ~80% объёма выгрузки. Логируем только при заметном
   * движении цены, смене состояния (trailStop/tp1Done) или раз в heartbeat —
   * остальное неинформативно для анализа стратегии.
   */
  private readonly lastHoldLog = new Map<
    string,
    { markPrice: number; trailStop: number; tp1Done: boolean; loggedAt: number }
  >();

  constructor(
    private readonly risk: RiskService,
    private readonly orders: OrderIntentService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    // Адаптер биржи MEXC (историческое имя поля сохранено ради минимального диффа).
    private readonly binanceSpot: MexcSpotService,
    private readonly regime: RegimeService,
    private readonly ai: DeepSeekService,
    private readonly aiDecisions: AiDecisionService,
    private readonly scanner: SymbolScannerService,
    private readonly capital: CapitalService,
    private readonly positions: SpotPositionService,
  ) {}

  /**
   * K4: механический BTC-режим-гейт входов. Делегирует в RegimeService, который
   * уже инжектирован (модули не трогаем). Возвращает risk-off при слабом BTC.
   */
  async isBtcRiskOff(): Promise<{ riskOff: boolean; reason: string | null }> {
    const r = await this.regime.evaluateBtcRegime();
    return { riskOff: r.riskOff, reason: r.reason };
  }

  /** K6: сколько ещё мс действует backoff SELL по символу (0 = можно пробовать). */
  private sellBackoffRemainingMs(symbol: string): number {
    const s = this.sellFailureState.get(symbol);
    if (s == null) return 0;
    return Math.max(0, s.nextAttemptAt - Date.now());
  }

  /** K6: SELL исполнился — серия неудач по символу сброшена. */
  private resetSellFailures(symbol: string): void {
    this.sellFailureState.delete(symbol);
  }

  /**
   * K6: очередная неудача SELL по символу. Инкремент счётчика; при достижении
   * порога — Telegram-алерт (один раз на серию) и backoff попыток (5→15→60 мин),
   * чтобы не жечь API/журнал при приостановке торгов парой на бирже.
   */
  private async registerSellFailure(p: {
    symbol: string;
    spotBaseUrl: string;
    baseAsset: string;
    quoteAsset: string;
    exitKind: SpotExitKind | null;
    markPrice: number;
    avgEntry: number;
    tracked: number;
  }): Promise<void> {
    const {
      symbol,
      spotBaseUrl,
      baseAsset,
      quoteAsset,
      exitKind,
      markPrice,
      avgEntry,
      tracked,
    } = p;
    const threshold =
      this.config.get<number>('strategy.sellFailureAlertThreshold') ?? 0;
    const prev = this.sellFailureState.get(symbol) ?? {
      count: 0,
      nextAttemptAt: 0,
      alerted: false,
    };
    const count = prev.count + 1;
    let nextAttemptAt = prev.nextAttemptAt;
    let alerted = prev.alerted;

    if (threshold > 0 && count >= threshold) {
      const over = count - threshold;
      const backoffMs =
        SELL_FAILURE_BACKOFF_MS[
          Math.min(over, SELL_FAILURE_BACKOFF_MS.length - 1)
        ];
      nextAttemptAt = Date.now() + backoffMs;
      if (!alerted) {
        alerted = true;
        const unrealizedPnl = (markPrice - avgEntry) * tracked;
        await this.orders.createIdempotent({
          idempotencyKey: `spot-SELL-failstreak-${symbol}-${Math.floor(Date.now() / 900_000)}`,
          provider: 'binance_spot',
          side: 'SPOT_SELL_MARKET',
          status: 'FAILED',
          payload: {
            spot: { baseUrl: spotBaseUrl, symbol, side: 'SELL', baseAsset },
            error:
              `Не удаётся продать ${symbol}: ${count} неудачных SELL подряд ` +
              `(${exitKind ?? 'exit'}). Вероятна приостановка торгов парой на MEXC. ` +
              `Незафиксированный P&L ≈ ${unrealizedPnl.toFixed(2)} ${quoteAsset}. ` +
              'Повторы с backoff (5→15→60 мин) — проверьте пару вручную.',
          } as Record<string, unknown>,
        });
      }
    }

    this.sellFailureState.set(symbol, { count, nextAttemptAt, alerted });
  }

  /**
   * Тик торговли. `allowEntries=false` (ночь, дневной лимит, пауза) запрещает только
   * НОВЫЕ входы: открытая позиция сопровождается всегда, иначе можно не выйти по SL.
   */
  async runPairSimulation(p: {
    notionalCap: number;
    allowEntries: boolean;
    /**
     * 1.6: быстрый тик сопровождения — только ведёт открытые позиции
     * (SL/emergency/трейл/TP), без скана рынка и новых входов.
     */
    managementOnly?: boolean;
  }): Promise<SimulationTickResult> {
    const { notionalCap, allowEntries, managementOnly = false } = p;
    const spotBaseUrl =
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com';
    const isTestnet = spotBaseUrl.includes('testnet');
    const executionMode = this.config.get<string>('executionMode');
    const configSymbol =
      this.config.get<string>('mexc.spotSymbol') ?? 'SOLUSDT';

    if (!this.binanceSpot.spotExecutionAllowed()) {
      await this.audit.log('warn', 'spot_execution_blocked', {
        message: 'Нет MEXC_API_KEY / MEXC_API_SECRET.',
      });
      return this.skipResult(executionMode, isTestnet);
    }

    const st = await this.loadState();
    const scannerEnabled = this.scanner.enabled();
    const base = { spotBaseUrl, isTestnet, executionMode };

    // Сопровождение идёт по сохранённым позициям, независимо от
    // SCANNER_ENABLED/MEXC_SPOT_SYMBOL: смена конфигурации на лету не должна
    // переключить бота на чужую монету, пока позиция открыта.
    const open = await this.positions.listAll();

    // Kill-switch «неподтверждённый fill»: пока ордер не досверен — новых входов нет,
    // повторный BUY по рассинхронизированному состоянию задваивает объём. Но §5.4.1:
    // блокируются только входы — позиции со status='open' сопровождаются и в
    // заблокированном тике, иначе соседняя позиция висит без SL/трейла/TP всё время
    // сверки (а при недоступной бирже — до ручной разблокировки).
    if (st?.blockedReason === 'unreconciled_fill') {
      const healthyManaged = await this.manageOpenPositions(
        open.filter((x) => x.status === 'open'),
        base,
        { isFullTick: !managementOnly },
      );
      const reconciled = await this.reconcileUnconfirmedFill(st, base);
      return reconciled.orderCreated
        ? reconciled
        : (healthyManaged ?? reconciled);
    }

    // PENDING-интенты старше порога = краш между отправкой ордера и записью
    // результата — блокируемся до ручной сверки, деньги могли быть потрачены.
    const stalePending = await this.failStalePendingIntents();
    if (stalePending) {
      return this.skipResult(executionMode, isTestnet);
    }

    const managed = await this.manageOpenPositions(open, base, {
      isFullTick: !managementOnly,
    });
    if (managed) return managed;

    // 1.6: быстрый тик сопровождает только открытые позиции — скан/вход это
    // работа медленного полного тика.
    if (managementOnly) return this.skipResult(executionMode, isTestnet);

    // Входы запрещены — не тратим квоту MEXC и вызовы AI.
    if (!allowEntries) return this.skipResult(executionMode, isTestnet);

    // §5.3.1: свободный слот — обязательное условие входа. Пересчитываем после
    // сопровождения: позиция могла закрыться прямо в этом тике.
    const slots = this.maxConcurrentPositions();
    const busy = await this.positions.countAll();
    if (!hasFreeSlot({ openPositions: busy, maxConcurrentPositions: slots })) {
      await this.audit.log('info', 'entry_skipped_no_free_slot', {
        openPositions: busy,
        maxConcurrentPositions: slots,
      });
      return this.skipResult(executionMode, isTestnet);
    }

    // Флет без сканера — прежнее поведение на одном символе.
    if (!scannerEnabled) {
      return this.openOnSymbol(configSymbol, base, {
        notionalCap,
        lastSellAt: this.lastSellAtFor(st, configSymbol),
      });
    }

    // Флет со сканером — поиск и ротация кандидата «идёт в рост».
    return this.scanAndOpen(st, base, notionalCap);
  }

  /**
   * Суммарный notional открытых позиций по текущему марку (§5.3.2). Цена
   * недоступна — берём cost basis: занизить занятую экспозицию опаснее, чем
   * завысить, поэтому позиция учитывается всегда.
   */
  private async currentPortfolioExposureUsdt(): Promise<number> {
    const open = await this.positions.listAll();
    let total = 0;
    for (const pos of open) {
      if (!(pos.qtyBase > 0)) continue;
      const tick = await this.binanceSpot.getTickerPrice(pos.symbol);
      const price = tick.ok ? tick.price : pos.avgEntryUsdt;
      total += pos.qtyBase * price;
    }
    return total;
  }

  /**
   * §5.6: случайная пауза между символами в цикле сопровождения. Джиттер, а не
   * фиксированный шаг: одинаковая пауза при рестартах снова выстраивает запросы
   * в одну и ту же сетку.
   */
  private async managementJitterDelay(): Promise<void> {
    const maxMs =
      this.config.get<number>('strategy.managementJitterMaxMs') ?? 0;
    if (!(maxMs > 0)) return;
    await new Promise((resolve) => setTimeout(resolve, Math.random() * maxMs));
  }

  /** Число параллельных слотов; ниже 1 не опускаемся — 0 означал бы «не торговать». */
  private maxConcurrentPositions(): number {
    return normalizeMaxConcurrentPositions(
      this.config.get<number>('strategy.maxConcurrentPositions') ?? 1,
    );
  }

  /**
   * Портфельный цикл сопровождения (§5.3.1): каждая позиция ведётся своим
   * manageSymbol. Возвращает результат, если тик уже «занят» — сопровождение
   * упало (watchdog) или по какой-то позиции прошёл ордер; null — все позиции
   * просто held, тик волен искать вход.
   *
   * Вход в том же тике, где что-то продалось, сознательно откладываем на
   * следующий: так тик с одним слотом ведёт себя ровно как раньше (закрыл —
   * вернул результат), а с двумя — теряет 45 с до входа, что дешевле, чем
   * входить по состоянию, которое только что менялось.
   */
  private async manageOpenPositions(
    open: SpotPositionState[],
    base: {
      spotBaseUrl: string;
      isTestnet: boolean;
      executionMode: string | undefined;
    },
    tick: { isFullTick: boolean },
  ): Promise<SimulationTickResult | null> {
    if (open.length === 0) {
      // Позиций нет — серия неудач сопровождения неактуальна.
      this.positionWatchdogFailStreak = 0;
      return null;
    }

    let anyFailed = false;
    let ordered: SimulationTickResult | null = null;
    let firstPosition = true;
    for (const pos of open) {
      // §5.6: разносим запросы свечей по позициям во времени. Перед первой не
      // ждём — пауза нужна только между обращениями к бирже.
      if (!firstPosition) await this.managementJitterDelay();
      firstPosition = false;
      const res = await this.manageSymbol(pos, base, tick);
      if (res.managementFailed === true) anyFailed = true;
      if (res.orderCreated && !ordered) ordered = res;
    }

    const watchdog = await this.trackPositionWatchdog(
      anyFailed,
      open.map((x) => x.symbol),
      base,
    );
    return watchdog ?? ordered;
  }

  private skipResult(
    executionMode: string | undefined,
    isTestnet: boolean,
  ): SimulationTickResult {
    return {
      ok: true,
      executionMode,
      orderCreated: false,
      order: null,
      isTestnet,
    };
  }

  private async fetchSymbolMeta(symbol: string): Promise<
    | {
        ok: true;
        markPrice: number;
        lot: { minQty: number; stepSize: number };
        minNotionalQuote: number;
        baseAsset: string;
        quoteAsset: string;
        quoteAssetPrecision: number;
      }
    | { ok: false }
  > {
    // Цена и фильтры символа независимы — последовательные запросы только
    // растили worst-case тика (сканер обходит до SCANNER_MAX_SYMBOLS_PER_SCAN пар).
    const [tick, symFil] = await Promise.all([
      this.binanceSpot.getTickerPrice(symbol),
      this.binanceSpot.getLotSizeFilter(symbol),
    ]);
    if (!tick.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'ticker_failed',
        error: tick.error,
        symbol,
      });
      return { ok: false };
    }
    if (!symFil.ok) {
      // Повторный WARN по одному и тому же символу в TTL блэклиста — спам;
      // getLotSizeFilter уже залогировал причину при первом обнаружении.
      await this.audit.log(symFil.cached ? 'info' : 'warn', 'tick_skip', {
        reason: 'lot_filter_failed',
        error: symFil.error,
        symbol,
      });
      return { ok: false };
    }
    return {
      ok: true,
      markPrice: tick.price,
      lot: symFil.lot,
      minNotionalQuote: symFil.minNotionalQuote,
      baseAsset: symFil.baseAsset,
      quoteAsset: symFil.quoteAsset,
      quoteAssetPrecision: symFil.quoteAssetPrecision,
    };
  }

  private async manageSymbol(
    pos: SpotPositionState,
    base: {
      spotBaseUrl: string;
      isTestnet: boolean;
      executionMode: string | undefined;
    },
    tick: { isFullTick: boolean },
  ): Promise<SimulationTickResult> {
    const symbol = pos.symbol;
    const meta = await this.fetchSymbolMeta(symbol);
    if (!meta.ok) {
      return {
        ...this.skipResult(base.executionMode, base.isTestnet),
        managementFailed: true,
      };
    }

    const tracked = pos.qtyBase;

    // P0-1 reconcile: залипшая пыль (< minQty / < minNotional) не может быть
    // продана и не должна занимать слот — закрываем её до сопровождения,
    // не доходя до manageOpenPosition (страховка + автолечение текущего залипания).
    if (
      isDustPosition({
        trackedBase: tracked,
        markPriceQuote: meta.markPrice,
        lot: meta.lot,
        minNotionalQuote: meta.minNotionalQuote,
      })
    ) {
      return this.closeDustPosition({
        symbol,
        spotBaseUrl: base.spotBaseUrl,
        baseAsset: meta.baseAsset,
        quoteAsset: meta.quoteAsset,
        dustQty: tracked,
        markPrice: meta.markPrice,
        realizedPnl: 0,
        isTestnet: base.isTestnet,
        executionMode: base.executionMode,
      });
    }

    const peakMark = computePeakMarkPrice({
      trackedBtc: tracked,
      prevPeakMarkUsdt: pos.peakMarkUsdt,
      markPrice: meta.markPrice,
    });
    return this.manageOpenPosition({
      symbol,
      spotBaseUrl: base.spotBaseUrl,
      isTestnet: base.isTestnet,
      executionMode: base.executionMode,
      markPrice: meta.markPrice,
      peakMark,
      tracked,
      avgEntry: pos.avgEntryUsdt,
      avgFillPrice: pos.avgFillPriceUsdt,
      tpPrice: pos.tpPriceUsdt,
      slPrice: pos.slPriceUsdt,
      tp1Price: pos.tp1PriceUsdt,
      tp2Price: pos.tp2PriceUsdt,
      tp1Done: pos.tp1Done,
      initialStopDist: pos.initialStopDistUsdt,
      trailStop: pos.trailingStopUsdt,
      baseAsset: meta.baseAsset,
      quoteAsset: meta.quoteAsset,
      lot: meta.lot,
      minNotionalQuote: meta.minNotionalQuote,
      positionOpenedAt: pos.openedAt,
      timeStopExtensionUsed: pos.timeStopExtensionUsed,
      isFullTick: tick.isFullTick,
    });
  }

  private async openOnSymbol(
    symbol: string,
    base: {
      spotBaseUrl: string;
      isTestnet: boolean;
      executionMode: string | undefined;
    },
    opts: { notionalCap: number; lastSellAt: Date | null },
  ): Promise<SimulationTickResult> {
    const meta = await this.fetchSymbolMeta(symbol);
    if (!meta.ok) return this.skipResult(base.executionMode, base.isTestnet);
    return this.tryOpenPosition({
      symbol,
      spotBaseUrl: base.spotBaseUrl,
      isTestnet: base.isTestnet,
      executionMode: base.executionMode,
      markPrice: meta.markPrice,
      baseAsset: meta.baseAsset,
      quoteAsset: meta.quoteAsset,
      lot: meta.lot,
      minNotionalQuote: meta.minNotionalQuote,
      quoteAssetPrecision: meta.quoteAssetPrecision,
      notionalCap: opts.notionalCap,
      lastSellAt: opts.lastSellAt,
    });
  }

  private async scanAndOpen(
    st: BotStateRow | null,
    base: {
      spotBaseUrl: string;
      isTestnet: boolean;
      executionMode: string | undefined;
    },
    notionalCap: number,
  ): Promise<SimulationTickResult> {
    const now = Date.now();
    const searchUntil = st?.searchCooldownUntilAt
      ? new Date(st.searchCooldownUntilAt).getTime()
      : 0;
    if (searchUntil > now) {
      await this.audit.log('info', 'scanner_search_cooldown', {
        resumeAt: new Date(searchUntil).toISOString(),
      });
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const cooldowns = this.readSymbolCooldowns(st);
    const banned = new Set<string>();
    for (const [sym, until] of Object.entries(cooldowns)) {
      if (until > now) banned.add(sym);
    }
    // §5.3.2: монета, по которой позиция уже открыта, выбывает ДО консультации
    // ИИ — иначе платный запрос сгорал бы ради входа, запрещённого инвариантом
    // «один символ — одна позиция».
    for (const sym of await this.positions.openSymbols()) banned.add(sym);

    const wait = this.config.get<number>('scanner.searchCooldownMs') ?? 600_000;
    const candidates = await this.scanner.rankCandidates(banned);
    if (candidates.length === 0) {
      await this.setSearchCooldown(now + wait);
      await this.audit.log('info', 'scanner_no_candidate', {
        excluded: banned.size,
        searchCooldownMs: wait,
      });
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const maxEval = this.config.get<number>('scanner.maxEntryEvaluations') ?? 5;
    for (const cand of candidates.slice(0, maxEval)) {
      const res = await this.openOnSymbol(cand.symbol, base, {
        notionalCap,
        lastSellAt: this.lastSellAtFor(st, cand.symbol),
      });
      if (res.orderCreated) {
        await this.setActiveSymbol(cand.symbol);
        await this.audit.log('info', 'scanner_entered', {
          symbol: cand.symbol,
          score: cand.score,
          returnPct: cand.returnPct,
          atrPercent: cand.atrPercent,
          adx: cand.adx,
          ...(res.entrySetup ?? {}),
        });
        return res;
      }
    }

    // Ни один кандидат не открылся — короткая пауза до следующего скана.
    await this.setSearchCooldown(now + wait);
    return this.skipResult(base.executionMode, base.isTestnet);
  }

  private readSymbolCooldowns(st: BotStateRow | null): Record<string, number> {
    const raw = st?.symbolCooldowns;
    if (raw == null || typeof raw !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = typeof v === 'number' ? v : Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
    return out;
  }

  private async setSearchCooldown(untilMs: number) {
    await this.drizzle.db
      .update(botState)
      .set({ searchCooldownUntilAt: new Date(untilMs), updatedAt: new Date() })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  private async setActiveSymbol(symbol: string) {
    await this.drizzle.db
      .update(botState)
      .set({
        activeSymbol: symbol,
        searchCooldownUntilAt: null,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  /**
   * Сторож сопровождения: K подряд неудачных тиков (ticker/lot/balance недоступны)
   * при открытой позиции → алерт «позиция без контроля» (§3.1). In-memory счётчик —
   * рестарт процесса естественным образом обнуляет серию.
   */
  private positionWatchdogFailStreak = 0;

  /**
   * P2-4: троттлинг скан-прохода ротации (in-memory epoch ms). Не чаще
   * rotationScanMinIntervalMs дёргаем сканер из hold-пути; рестарт обнуляет.
   */
  private lastRotationScanAt = 0;

  private async trackPositionWatchdog(
    failed: boolean,
    symbols: string[],
    base: { executionMode: string | undefined; isTestnet: boolean },
  ): Promise<SimulationTickResult | null> {
    if (!failed) {
      this.positionWatchdogFailStreak = 0;
      return null;
    }
    this.positionWatchdogFailStreak += 1;
    const maxFailures =
      this.config.get<number>('strategy.positionWatchdogMaxFailures') ?? 3;
    if (this.positionWatchdogFailStreak < maxFailures) return null;

    const list = symbols.join(', ');
    await this.audit.log('error', 'position_watchdog_triggered', {
      symbols,
      failStreak: this.positionWatchdogFailStreak,
    });
    // Дедуп раз в час — иначе алерт повторялся бы каждый тик, пока не восстановится.
    const alertKey = `position-watchdog-${symbols.join('-')}-${Math.floor(Date.now() / 3_600_000)}`;
    const { record, created } = await this.orders.createIdempotent({
      idempotencyKey: alertKey,
      provider: 'binance_spot',
      side: 'SPOT_SELL_MARKET',
      status: 'FAILED',
      payload: {
        error:
          `Позиция без контроля: ${this.positionWatchdogFailStreak} тиков подряд не удалось ` +
          `получить цену/баланс (${list}). SL/TP/трейлинг не обновляются. Проверьте API MEXC и позиции вручную.`,
      } as Record<string, unknown>,
    });
    return {
      ok: true,
      executionMode: base.executionMode,
      orderCreated: created,
      order: created ? record : null,
      isTestnet: base.isTestnet,
    };
  }

  /** Позиция закрыта: снять активный символ; при убытке — забанить символ. */
  /**
   * Позиция закрыта: снять активный символ; при убытке — забанить символ;
   * сдвинуть anti-martingale риск (прибыль → выше, убыток → откат к полу).
   */
  private async onPositionClosed(symbol: string, realizedPnl: number) {
    this.lastHoldLog.delete(symbol);
    const st = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const cooldowns = this.readSymbolCooldowns(st);
    const now = Date.now();
    for (const [k, until] of Object.entries(cooldowns)) {
      if (until <= now) delete cooldowns[k];
    }
    cooldowns[symbol] = computeSymbolCooldownUntil({
      now,
      realizedPnl,
      reentryCooldownMs:
        this.config.get<number>('scanner.symbolReentryCooldownMs') ?? 900_000,
      lossCooldownMs:
        this.config.get<number>('scanner.symbolLossCooldownMs') ?? 3_600_000,
    });

    const ladder = this.risk.riskLadder;
    const riskPercent = nextRiskPercent({
      prev: this.risk.getCurrentRiskPercent(st),
      realizedPnl,
      ladder,
    });

    await this.drizzle.db
      .update(botState)
      .set({
        activeSymbol: null,
        symbolCooldowns: cooldowns,
        currentRiskPercent: riskPercent.toFixed(3),
        // Позиция закрыта — сбрасываем отметку открытия (time-stop/ротация).
        positionOpenedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));

    await this.audit.log('info', 'risk_percent_updated', {
      symbol,
      realizedPnl,
      riskPercent,
      min: ladder.min,
      max: ladder.max,
    });
  }

  /**
   * Закрыть позицию, остаток которой — непродаваемая пыль (< minQty или
   * < minNotional). Единый путь для трёх точек (P0-1): пред-SELL пыль,
   * остаток после SELL и reconcile на старте тика. Обнуляет состояние,
   * снимает activeSymbol/пересчитывает риск (onPositionClosed), ставит
   * sell-кулдаун и уведомляет владельца — монеты остаются на балансе MEXC.
   */
  /**
   * Механические выходы «по времени» (§6.2) и «мягкая ротация» (P2-4) — оценка в
   * hold-пути, когда приоритетные выходы (SL/TP/трейлинг) не сработали. Возвращает
   * exitKind ('time_stop' | 'rotation') или null. SL неприкосновенен: это
   * отдельный, более слабый триггер, а не сдвиг стопа.
   */
  private async evaluateTimeAndRotationExit(p: {
    symbol: string;
    baseAsset: string;
    markPrice: number;
    peakMark: number;
    slPrice: number;
    tp1Price: number;
    /** Реальная fill-цена (geoEntry), НЕ cost-basis avgEntry — см. P0. */
    avgEntry: number;
    initialStopDist: number;
    tp1Done: boolean;
    trailStop: number;
    positionOpenedAt: Date | null;
    timeStopExtensionUsed: boolean;
    isFullTick: boolean;
  }): Promise<{
    exitKind: SpotExitKind | null;
    grantTimeStopExtension?: boolean;
  }> {
    // Оба триггера — только на «неактивированной» позиции: TP1 не был и трейлинг
    // не включён (позиция ещё не в управляемой прибыли).
    if (p.tp1Done || p.trailStop > 0) return { exitKind: null };
    const openedAtMs = p.positionOpenedAt ? p.positionOpenedAt.getTime() : 0;
    if (!(openedAtMs > 0)) return { exitKind: null }; // legacy-позиция без отметки — не трогаем
    const ageMs = Date.now() - openedAtMs;

    // 1) Time-stop: держим дольше N часов без прогресса → выходим по рынку.
    // P1 §3.1: перед ПЕРВЫМ срабатыванием (продление ещё не использовано) и при
    // включённом AI_EXIT_ENABLED спрашиваем ИИ — HOLD с достаточной уверенностью
    // продлевает дедлайн РОВНО ОДИН раз; иначе (SELL/низкая увер./ИИ недоступен)
    // продаём как раньше — fail-closed к текущему поведению.
    const timeStopHours =
      this.config.get<number>('strategy.timeStopHours') ?? 0;
    if (timeStopHours > 0) {
      const extensionHours =
        this.config.get<number>('strategy.aiTimeStopExtensionHours') ?? 4;
      const effectiveHours = p.timeStopExtensionUsed
        ? timeStopHours + extensionHours
        : timeStopHours;
      if (ageMs >= effectiveHours * 3_600_000) {
        const aiExitEnabled =
          this.config.get<boolean>('strategy.aiExitEnabled') ?? false;
        // C2: продление гейтится собственным флагом — единственное срабатывание
        // за неделю наблюдений увеличило убыток, поэтому механику оставляем, но
        // выключаем отдельно от остальных AI-выходов.
        const extensionEnabled =
          this.config.get<boolean>('strategy.aiTimeStopExtensionEnabled') ??
          false;
        if (
          aiExitEnabled &&
          extensionEnabled &&
          !p.timeStopExtensionUsed &&
          extensionHours > 0
        ) {
          const extended = await this.gateTimeStopWithAi(
            p,
            ageMs,
            timeStopHours,
            extensionHours,
          );
          if (extended) return { exitKind: null, grantTimeStopExtension: true };
        }
        await this.audit.log('info', 'time_stop_triggered', {
          symbol: p.symbol,
          ageHours: ageMs / 3_600_000,
          timeStopHours: effectiveHours,
        });
        return { exitKind: 'time_stop' };
      }
    }

    // 2) Мягкая ротация (по умолчанию выкл). Все условия внутри — И, не ИЛИ.
    const rotationExit = await this.evaluateRotation(p, ageMs);
    if (rotationExit) return { exitKind: rotationExit };

    // 3) P1 §3.2: периодический AI-review «неразогнанной» позиции — момент
    // умер, но ни time_stop, ни ротация ещё не сработали. Только на ПОЛНОМ
    // тике (не быстром 45с) — не тратим латентность/деньги на горячем пути.
    const aiExitExit = await this.evaluatePeriodicAiExitReview(p, ageMs);
    if (aiExitExit) return { exitKind: aiExitExit };

    return { exitKind: null };
  }

  /**
   * P1 §3.1: спрашивает ИИ, стоит ли продлить дедлайн time_stop. true — продлить
   * (звонок ai_time_stop_extended уже залогирован); false — продавать как обычно
   * (SELL/низкая уверенность/ИИ недоступен/индикаторы недоступны — fail-closed).
   */
  private async gateTimeStopWithAi(
    p: {
      symbol: string;
      baseAsset: string;
      markPrice: number;
      peakMark: number;
      slPrice: number;
      tp1Price: number;
      avgEntry: number;
      initialStopDist: number;
    },
    ageMs: number,
    timeStopHours: number,
    extensionHours: number,
  ): Promise<boolean> {
    const indicators = await this.regime.getExitIndicators(p.symbol);
    if (!indicators.ok) return false;
    const btcChange24hPct = await this.fetchBtcChange24hForAiExit();
    const ctx = this.buildAiExitContext(
      p,
      ageMs,
      indicators,
      'time_stop_gate',
      { timeStopHours, extensionHours },
      btcChange24hPct,
    );
    const decision = await this.ai.confirmExit(ctx);
    const minConf =
      this.config.get<number>('strategy.aiExitMinConfidence') ?? 65;
    if (
      decision.consulted &&
      decision.action === 'HOLD' &&
      (decision.confidence ?? 0) >= minConf
    ) {
      await this.audit.log('info', 'ai_time_stop_extended', {
        symbol: p.symbol,
        confidence: decision.confidence,
        reason: decision.reason,
        extensionHours,
      });
      return true;
    }
    if (decision.consulted) {
      await this.audit.log('info', 'ai_time_stop_confirmed_sell', {
        symbol: p.symbol,
        action: decision.action,
        confidence: decision.confidence,
        reason: decision.reason,
      });
    }
    return false;
  }

  /**
   * P1 §3.2: периодический review «неразогнанной» позиции. Возвращает 'ai_exit',
   * только если ИИ ответил SELL с уверенностью ≥ порога; иначе null (HOLD/
   * молчание/ошибка/индикаторы недоступны — fail-closed = держим, как сейчас).
   */
  private async evaluatePeriodicAiExitReview(
    p: {
      symbol: string;
      baseAsset: string;
      markPrice: number;
      peakMark: number;
      slPrice: number;
      tp1Price: number;
      avgEntry: number;
      initialStopDist: number;
      isFullTick: boolean;
    },
    ageMs: number,
  ): Promise<SpotExitKind | null> {
    if (!(this.config.get<boolean>('strategy.aiExitEnabled') ?? false)) {
      return null;
    }
    // §3.2: интервал 0 (или ≤0) — периодический review выключен (гейт time_stop
    // при этом продолжает работать отдельно).
    const reviewIntervalMs =
      this.config.get<number>('strategy.aiExitReviewIntervalMs') ?? 3_600_000;
    if (!(reviewIntervalMs > 0)) return null;
    // Не дёргаем ИИ на быстром 45с сопровождении — только на полном тике.
    if (!p.isFullTick) return null;
    const minHoldMs =
      this.config.get<number>('strategy.aiExitMinHoldMs') ?? 7_200_000;
    if (ageMs < minHoldMs) return null;

    const indicators = await this.regime.getExitIndicators(p.symbol);
    if (!indicators.ok) return null;
    const btcChange24hPct = await this.fetchBtcChange24hForAiExit();
    const ctx = this.buildAiExitContext(
      p,
      ageMs,
      indicators,
      'periodic_review',
      undefined,
      btcChange24hPct,
    );
    const decision = await this.ai.confirmExit(ctx);
    const minConf =
      this.config.get<number>('strategy.aiExitMinConfidence') ?? 65;
    if (
      decision.consulted &&
      decision.action === 'SELL' &&
      (decision.confidence ?? 0) >= minConf
    ) {
      await this.audit.log('info', 'ai_exit_triggered', {
        symbol: p.symbol,
        confidence: decision.confidence,
        reason: decision.reason,
        ageHours: ageMs / 3_600_000,
      });
      return 'ai_exit';
    }
    return null;
  }

  /** Best-effort изменение BTC за 24ч для контекста AI-review — молчаливый null при сбое. */
  private async fetchBtcChange24hForAiExit(): Promise<number | undefined> {
    const btcTick = await this.binanceSpot.getTicker24hr('BTCUSDT');
    return btcTick.ok ? btcTick.priceChangePercent : undefined;
  }

  /** Собирает AiExitContext из состояния позиции + снимка индикаторов. */
  private buildAiExitContext(
    p: {
      symbol: string;
      baseAsset: string;
      markPrice: number;
      peakMark: number;
      slPrice: number;
      tp1Price: number;
      avgEntry: number;
      initialStopDist: number;
    },
    ageMs: number,
    indicators: ExitIndicatorSnapshot,
    reviewReason: 'time_stop_gate' | 'periodic_review',
    extra: { timeStopHours: number; extensionHours: number } | undefined,
    btcChange24hPct: number | undefined,
  ): AiExitContext {
    const geoEntry = p.avgEntry;
    const unrealizedPnlPercent =
      geoEntry > 0 ? ((p.markPrice - geoEntry) / geoEntry) * 100 : 0;
    const peakProfitR =
      p.initialStopDist > 0 ? (p.peakMark - geoEntry) / p.initialStopDist : 0;
    const drawdownFromPeakR =
      p.initialStopDist > 0
        ? (p.peakMark - p.markPrice) / p.initialStopDist
        : 0;
    const distanceToSlPercent =
      p.slPrice > 0 && p.markPrice > 0
        ? ((p.markPrice - p.slPrice) / p.markPrice) * 100
        : 0;
    const distanceToTp1Percent =
      p.tp1Price > 0 && p.markPrice > 0
        ? ((p.tp1Price - p.markPrice) / p.markPrice) * 100
        : null;
    return {
      symbol: p.symbol,
      baseAsset: p.baseAsset,
      markPrice: p.markPrice,
      avgFillPrice: geoEntry,
      ageHours: ageMs / 3_600_000,
      unrealizedPnlPercent,
      peakProfitR,
      drawdownFromPeakR,
      distanceToSlPercent,
      distanceToTp1Percent,
      ema20: indicators.ema20,
      ema50: indicators.ema50,
      ema200: indicators.ema200,
      ema20_4h: indicators.ema20_4h,
      ema50_4h: indicators.ema50_4h,
      ema50Slope4h: indicators.ema50Slope4h,
      rsi14: indicators.rsi14,
      rsi14Prev: indicators.rsi14Prev,
      adx14: indicators.adx14,
      atr14: indicators.atr,
      atrPercent: indicators.atrPercent,
      trend4hUp: indicators.trend4hUp,
      recentCloses1h: indicators.recentCloses1h,
      recentCloses4h: indicators.recentCloses4h,
      btcChange24hPct,
      reviewReason,
      timeStopHours: extra?.timeStopHours,
      extensionHours: extra?.extensionHours,
    };
  }

  /** Мягкая ротация (§P2-4, по умолчанию выкл). Все условия внутри — И, не ИЛИ. */
  private async evaluateRotation(
    p: {
      symbol: string;
      markPrice: number;
      avgEntry: number;
      initialStopDist: number;
    },
    ageMs: number,
  ): Promise<SpotExitKind | null> {
    const rotationEnabled =
      this.config.get<boolean>('strategy.rotationEnabled') ?? false;
    if (!rotationEnabled) return null;
    const minHoldMs =
      this.config.get<number>('strategy.rotationMinHoldMs') ?? 14_400_000;
    if (ageMs < minHoldMs) return null;
    // Нулевая зона PnL: |mark − avg| ≤ neutralR × initialStopDist.
    const neutralR =
      this.config.get<number>('strategy.rotationNeutralZoneR') ?? 0.3;
    if (!(p.initialStopDist > 0) || !(p.avgEntry > 0)) return null;
    if (Math.abs(p.markPrice - p.avgEntry) > neutralR * p.initialStopDist) {
      return null;
    }
    // Лимит ротаций за UTC-сутки (анти-зацикливание).
    const maxPerDay =
      this.config.get<number>('strategy.rotationMaxPerDay') ?? 2;
    if (maxPerDay <= 0) return null;
    const usedToday = await this.countRotationsToday();
    if (usedToday >= maxPerDay) return null;
    // Троттлинг скан-прохода: не чаще раза в час дёргаем сканер.
    const scanInterval =
      this.config.get<number>('strategy.rotationScanMinIntervalMs') ??
      3_600_000;
    const now = Date.now();
    if (now - this.lastRotationScanAt < scanInterval) return null;
    this.lastRotationScanAt = now;
    // Лёгкий проход сканера: исключаем текущий символ и забаненные.
    const rotSt = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const cooldowns = this.readSymbolCooldowns(rotSt);
    const banned = new Set<string>([p.symbol]);
    // Уже открытые позиции — не кандидаты: вход по ним запрещён инвариантом
    // «один символ — одна позиция», ротация обменяла бы минус на пустой слот.
    for (const sym of await this.positions.openSymbols()) banned.add(sym);
    for (const [sym, until] of Object.entries(cooldowns)) {
      if (until > now) banned.add(sym);
    }
    const candidates = await this.scanner.rankCandidates(banned);
    const best = candidates[0];
    const minScore =
      this.config.get<number>('strategy.rotationMinCandidateScore') ?? 70;
    if (!best || best.score < minScore) return null;
    await this.audit.log('info', 'rotation_triggered', {
      symbol: p.symbol,
      ageHours: ageMs / 3_600_000,
      candidate: best.symbol,
      candidateScore: best.score,
      usedToday,
      maxPerDay,
    });
    return 'rotation';
  }

  /** Число ротаций (exitKind rotation) за текущие UTC-сутки — лимит анти-зацикливания. */
  private async countRotationsToday(): Promise<number> {
    const now = new Date();
    const utcMidnight = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const rows = await this.drizzle.db
      .select({ payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          eq(orderIntent.provider, 'binance_spot'),
          eq(orderIntent.status, 'EXECUTED'),
          gte(orderIntent.createdAt, utcMidnight),
        ),
      );
    let count = 0;
    for (const r of rows) {
      const pl = r.payload as SpotLivePayload | null;
      if (pl?.spot?.side === 'SELL' && pl.roundtrip?.exitKind === 'rotation') {
        count++;
      }
    }
    return count;
  }

  private async closeDustPosition(args: {
    symbol: string;
    spotBaseUrl: string;
    baseAsset: string;
    quoteAsset: string;
    dustQty: number;
    markPrice: number;
    realizedPnl: number;
    isTestnet: boolean;
    executionMode: string | undefined;
  }): Promise<SimulationTickResult> {
    const {
      symbol,
      spotBaseUrl,
      baseAsset,
      quoteAsset,
      dustQty,
      markPrice,
      realizedPnl,
      isTestnet,
      executionMode,
    } = args;
    await this.persistState(symbol, {
      tracked: 0,
      avgEntry: 0,
      peakMark: 0,
      trailStop: 0,
      tpPrice: 0,
      slPrice: 0,
      tp1Price: 0,
      tp2Price: 0,
      tp1Done: false,
      initialStopDist: 0,
      avgFillPrice: 0,
      recordSellCooldown: true,
      positionOpenedAt: null,
      timeStopExtensionUsed: false,
    });
    await this.onPositionClosed(symbol, realizedPnl);
    const dustValueUsdt = dustQty * markPrice;
    await this.audit.log('warn', 'roundtrip_dust_written_off', {
      symbol,
      dustQty,
      dustValueUsdt,
      realizedPnl,
    });
    const { record, created } = await this.orders.createIdempotent({
      idempotencyKey: `spot-dust-${symbol}-${Date.now()}`,
      provider: 'binance_spot',
      side: 'SPOT_SELL_MARKET',
      status: 'FAILED',
      payload: {
        spot: { baseUrl: spotBaseUrl, symbol, side: 'SELL', baseAsset },
        error:
          `Позиция закрыта, остаток ${dustQty} ${baseAsset} ≈ ` +
          `${dustValueUsdt.toFixed(2)} ${quoteAsset} ниже минимального ордера ` +
          'биржи и списан в пыль. Монеты остаются на балансе MEXC.',
      } as Record<string, unknown>,
    });
    return {
      ok: true,
      executionMode,
      orderCreated: created,
      order: created ? record : null,
      isTestnet,
    };
  }

  private async manageOpenPosition(p: {
    symbol: string;
    spotBaseUrl: string;
    isTestnet: boolean;
    executionMode: string | undefined;
    markPrice: number;
    peakMark: number;
    tracked: number;
    avgEntry: number;
    /** P0: цена исполнения входа для геометрии (0 у legacy → fallback на avgEntry). */
    avgFillPrice: number;
    tpPrice: number;
    slPrice: number;
    tp1Price: number;
    tp2Price: number;
    tp1Done: boolean;
    initialStopDist: number;
    trailStop: number;
    baseAsset: string;
    quoteAsset: string;
    lot: { minQty: number; stepSize: number };
    minNotionalQuote: number;
    positionOpenedAt: Date | null;
    timeStopExtensionUsed: boolean;
    /** P1 §3.2: периодический AI-review только на полном тике. */
    isFullTick: boolean;
  }): Promise<SimulationTickResult> {
    const {
      symbol,
      spotBaseUrl,
      isTestnet,
      executionMode,
      markPrice,
      peakMark,
      tracked,
      avgEntry,
      avgFillPrice,
      timeStopExtensionUsed,
      isFullTick,
      tpPrice,
      slPrice,
      tp1Price,
      tp2Price,
      tp1Done,
      initialStopDist,
      trailStop,
      baseAsset,
      quoteAsset,
      lot,
      minNotionalQuote,
      positionOpenedAt,
    } = p;

    // P0 (SELL_FIX_PLAN §2): вся геометрия выхода (SL/TP/трейл/emergency-дистанции)
    // считается от РЕАЛЬНОЙ цены исполнения входа, а не от avgEntry (тот завышен
    // на списанную при покупке пыль/комиссию и сдвигал уровни вверх). avgEntry
    // остаётся ТОЛЬКО cost basis для realized PnL. Legacy-позиция без fill-цены
    // (avgFillPrice=0) — fallback на avgEntry: поведение не хуже прежнего.
    const geoEntry = avgFillPrice > 0 ? avgFillPrice : avgEntry;

    // K2: emergency — «защита от катастрофы», а не второй трейлинг. Порог адаптивен:
    // max(floor из конфига, 1.3 × дистанция трейла после TP1 в %). Фиксированные 3%
    // на ATR>1.7% строго уже трейла (1.2×1.5×ATR) и обрезали прибыльные хвосты (K2).
    const emergencyFloorPct =
      this.config.get<number>('mexc.roundtripEmergencyDrawdownPercent') ?? 0;
    const emergencyTrailMultAfterTp1 =
      this.config.get<number>('strategy.trailDistMultAfterTp1') ?? 1.2;
    const emergencyBaseRiskDist =
      initialStopDist > 0 ? initialStopDist : Math.max(0, geoEntry - slPrice);
    const trailDistAfterTp1Pct =
      geoEntry > 0
        ? ((emergencyBaseRiskDist * emergencyTrailMultAfterTp1) / geoEntry) *
          100
        : 0;
    const emergencyPct =
      emergencyFloorPct > 0
        ? Math.max(emergencyFloorPct, 1.3 * trailDistAfterTp1Pct)
        : 0;

    const feePct = this.config.get<number>('strategy.spotTakerFeePercent') ?? 0;
    const minNetTpPct =
      this.config.get<number>('strategy.minNetTpPercent') ?? 0;
    const slPctCfg =
      slPrice > 0 && geoEntry > 0 ? ((geoEntry - slPrice) / geoEntry) * 100 : 0;
    const tp1PctCfg =
      tp1Price > 0 && geoEntry > 0
        ? ((tp1Price - geoEntry) / geoEntry) * 100
        : 0;
    const tp2PctCfg =
      tp2Price > 0 && geoEntry > 0
        ? ((tp2Price - geoEntry) / geoEntry) * 100
        : 0;
    // Legacy: позиция, открытая до миграции (нет tp1/tp2) — полагаемся на единый tpPrice.
    const legacyTpPctCfg =
      tp1PctCfg === 0 && tp2PctCfg === 0 && tpPrice > 0 && geoEntry > 0
        ? ((tpPrice - geoEntry) / geoEntry) * 100
        : 0;
    const effectiveTp1Pct =
      tp1PctCfg > 0
        ? effectiveTakeProfitPercent({
            configuredPercent: tp1PctCfg,
            minPercent: minNetTpPct,
            assumedRoundtripFeePercent: 2 * feePct,
          })
        : 0;
    const effectiveTp2Pct =
      tp2PctCfg > 0
        ? effectiveTakeProfitPercent({
            configuredPercent: tp2PctCfg,
            minPercent: minNetTpPct,
            assumedRoundtripFeePercent: 2 * feePct,
          })
        : legacyTpPctCfg > 0
          ? effectiveTakeProfitPercent({
              configuredPercent: legacyTpPctCfg,
              minPercent: minNetTpPct,
              assumedRoundtripFeePercent: 2 * feePct,
            })
          : 0;

    const slHit =
      slPrice > 0 &&
      priceHitsStopLoss({
        markPrice,
        avgEntryUsdt: geoEntry,
        stopLossPercent: slPctCfg,
      });
    const emergencyHit =
      emergencyPct > 0 &&
      priceHitsEmergencyDrawdown({
        markPrice,
        peakMarkUsdt: peakMark,
        drawdownPercent: emergencyPct,
      });
    const trailingHit = trailStop > 0 && markPrice <= trailStop;
    const tp2Hit =
      effectiveTp2Pct > 0 &&
      priceHitsTakeProfit({
        markPrice,
        avgEntryUsdt: geoEntry,
        takeProfitPercent: effectiveTp2Pct,
      });
    const tp1Hit =
      !tp1Done &&
      effectiveTp1Pct > 0 &&
      priceHitsTakeProfit({
        markPrice,
        avgEntryUsdt: geoEntry,
        takeProfitPercent: effectiveTp1Pct,
      });

    let exitKind: SpotExitKind | null = null;
    let isPartial = false;
    if (slHit) exitKind = 'stop_loss';
    else if (emergencyHit) exitKind = 'emergency_drawdown';
    else if (trailingHit) exitKind = 'trailing_stop';
    else if (tp2Hit) exitKind = 'take_profit';
    else if (tp1Hit) {
      exitKind = 'take_profit_partial';
      isPartial = true;
    }

    // Механические выходы по времени/ротации/ai-review — только если приоритетные
    // (SL/emergency/трейлинг/TP) не сработали. Они слабее и НЕ двигают SL.
    let grantTimeStopExtension = false;
    if (exitKind == null) {
      const tsResult = await this.evaluateTimeAndRotationExit({
        symbol,
        baseAsset,
        markPrice,
        peakMark,
        slPrice,
        tp1Price,
        // R-геометрия ротации (нулевая зона) и AI-контекста — от той же
        // fill-цены, что и initialStopDist, иначе R считался бы в разных базах.
        avgEntry: geoEntry,
        initialStopDist,
        tp1Done,
        trailStop,
        positionOpenedAt,
        timeStopExtensionUsed,
        isFullTick,
      });
      exitKind = tsResult.exitKind;
      grantTimeStopExtension = tsResult.grantTimeStopExtension === true;
    }

    // P2 giveback-guard (SELL_FIX_PLAN §4): «неразогнанная» позиция (TP1 не взят,
    // трейл не активирован) успела достичь ≥ activationR прибыли и сползла к ≤ 0 —
    // выходим, не дожидаясь time-stop на локальном дне. Тот же тир приоритета, что
    // time_stop/rotation (слабее всех механических хард-выходов). Default-off.
    if (
      exitKind == null &&
      !tp1Done &&
      trailStop === 0 &&
      initialStopDist > 0 &&
      (this.config.get<boolean>('strategy.givebackEnabled') ?? false)
    ) {
      const activationR =
        this.config.get<number>('strategy.givebackActivationR') ?? 0.5;
      const peakProfitR = (peakMark - geoEntry) / initialStopDist;
      if (
        activationR > 0 &&
        peakProfitR >= activationR &&
        markPrice <= geoEntry
      ) {
        await this.audit.log('info', 'giveback_triggered', {
          symbol,
          peakProfitR,
          activationR,
          markPrice,
          geoEntry,
          peakMark,
        });
        exitKind = 'giveback';
      }
    }

    if (exitKind == null) {
      const activationMult =
        this.config.get<number>('strategy.atrTrailActivationMult') ?? 0.7;
      const trailMultBeforeTp1 =
        this.config.get<number>('strategy.trailDistMultBeforeTp1') ?? 1.0;
      const trailMultAfterTp1 =
        this.config.get<number>('strategy.trailDistMultAfterTp1') ?? 1.2;
      // Базовая дистанция риска — зафиксирована при входе; иначе fallback на текущую SL-разницу.
      const baseRiskDist =
        initialStopDist > 0 ? initialStopDist : Math.max(0, geoEntry - slPrice);
      // После TP1 трейл даёт остатку дышать (шире базового риска), давая прибыли расти.
      const trailDist =
        baseRiskDist * (tp1Done ? trailMultAfterTp1 : trailMultBeforeTp1);
      const activationAbs = baseRiskDist * activationMult;
      // P0: прибыль для активации трейла — от реальной цены входа, иначе бот
      // «не видит» ~R прибыли, съеденной завышенным avgEntry (кейс ZEC).
      const profitAbs = markPrice - geoEntry;
      let newTrail = trailStop;
      if (profitAbs >= activationAbs && trailDist > 0) {
        const candidate = markPrice - trailDist;
        newTrail = Math.max(trailStop, candidate, slPrice);
      }

      await this.persistState(symbol, {
        tracked,
        avgEntry,
        avgFillPrice,
        peakMark,
        trailStop: newTrail,
        tpPrice,
        slPrice,
        tp1Price,
        tp2Price,
        tp1Done,
        initialStopDist,
        recordSellCooldown: false,
        timeStopExtensionUsed: timeStopExtensionUsed || grantTimeStopExtension,
      });
      const prevHoldLog = this.lastHoldLog.get(symbol);
      const priceMovedPct =
        prevHoldLog && prevHoldLog.markPrice > 0
          ? Math.abs(
              (markPrice - prevHoldLog.markPrice) / prevHoldLog.markPrice,
            ) * 100
          : Infinity;
      const holdLogMinMovePct =
        this.config.get<number>('strategy.holdLogMinPriceMovePercent') ?? 0.3;
      const holdLogHeartbeatMs =
        this.config.get<number>('strategy.holdLogHeartbeatMs') ?? 900_000;
      const stateChanged =
        !prevHoldLog ||
        prevHoldLog.trailStop !== newTrail ||
        prevHoldLog.tp1Done !== tp1Done;
      const stale =
        !prevHoldLog || Date.now() - prevHoldLog.loggedAt >= holdLogHeartbeatMs;
      if (stateChanged || stale || priceMovedPct >= holdLogMinMovePct) {
        this.lastHoldLog.set(symbol, {
          markPrice,
          trailStop: newTrail,
          tp1Done,
          loggedAt: Date.now(),
        });
        await this.audit.log('info', 'tick_hold_position', {
          symbol,
          markPrice,
          avgEntry,
          tpPrice,
          tp1Price,
          tp2Price,
          slPrice,
          trailStop: newTrail,
          peakMark,
          tp1Done: tp1Done ? 1 : 0,
        });
      }
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    // K6: серия неудачных SELL по символу → backoff. Пока backoff активен, не жжём
    // API/журнал повторами. managementFailed=true — watchdog видит потерю контроля.
    // EXIT_RISK_FIX (2026-07-20): хард-стопы (stop_loss/emergency_drawdown) — защита
    // от катастрофы, их пытаемся исполнять КАЖДЫЙ тик, минуя soft-backoff: при
    // транзиентном сбое (rate-limit/сеть) backoff до 60 мин иначе подавлял бы свежий
    // стоп-лосс на обвале. Трейлинг сюда НЕ входит (срабатывает от пика, не катастрофа).
    const isHardStop =
      exitKind === 'stop_loss' || exitKind === 'emergency_drawdown';
    const sellBackoffMs = this.sellBackoffRemainingMs(symbol);
    if (sellBackoffMs > 0 && !isHardStop) {
      await this.audit.log('warn', 'sell_backoff_active', {
        symbol,
        exitKind,
        remainingMs: sellBackoffMs,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
        managementFailed: true,
      };
    }

    const bal = await this.binanceSpot.getAccountBalances();
    if (!bal.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'balance_failed',
        error: bal.error,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
        managementFailed: true,
      };
    }
    const row = bal.balances.find((b) => b.asset === baseAsset);
    const freeBase = row != null ? parseFloat(row.free) : 0;

    // Заявленное поведение MEXC_SPOT_BALANCE_DIVERGENCE_MAX_PCT: сильное
    // расхождение free базы и учтённой позиции = чужие движения по счёту —
    // SELL не отправляем, чтобы не продать не своё/не то количество.
    const divMaxPct =
      this.config.get<number>('mexc.roundtripBalanceDivergenceMaxPct') ?? 0;
    if (divMaxPct > 0) {
      const { block, deviationPct } = balanceDivergenceBlocksRoundtrip({
        freeBase,
        trackedBase: tracked,
        maxDivergencePct: divMaxPct,
      });
      if (block) {
        await this.audit.log('warn', 'sell_blocked_balance_divergence', {
          tracked,
          freeBase,
          deviationPct,
          maxAllowedPct: divMaxPct,
          baseAsset,
          symbol,
          exitKind,
        });
        // K5: алерт не реже раза в 15 мин (был час) — при обвале молчание до 57 мин
        // после первого алерта недопустимо. Идемпотентный ключ по 15-мин бакету.
        const unrealizedPnl = (markPrice - avgEntry) * tracked;
        const alertKey = `spot-SELL-divblock-${symbol}-${Math.floor(Date.now() / 900_000)}`;
        const { record, created } = await this.orders.createIdempotent({
          idempotencyKey: alertKey,
          provider: 'binance_spot',
          side: 'SPOT_SELL_MARKET',
          status: 'FAILED',
          payload: {
            spot: { baseUrl: spotBaseUrl, symbol, side: 'SELL', baseAsset },
            error:
              `SELL заблокирован по ${symbol}: расхождение баланса ${baseAsset} ` +
              `(свободно ${freeBase}, учтено ${tracked}, отклонение ${deviationPct.toFixed(2)}%). ` +
              `Незафиксированный P&L ≈ ${unrealizedPnl.toFixed(2)} ${quoteAsset}. ` +
              'Сверьте счёт на MEXC вручную.',
          } as Record<string, unknown>,
        });
        return {
          ok: true,
          executionMode,
          orderCreated: created,
          order: created ? record : null,
          isTestnet,
        };
      }
    }

    const tp1SellFraction = Math.max(
      0.1,
      Math.min(0.9, this.config.get<number>('strategy.tp1SellFraction') ?? 0.5),
    );
    let desiredTracked = isPartial ? tracked * tp1SellFraction : tracked;
    let sellCheck = computeSellQuantityRespectingMinNotional({
      freeBtc: freeBase,
      trackedBtc: desiredTracked,
      lot,
      markPriceQuote: markPrice,
      minNotionalQuote,
    });

    // Доля TP1 непродаваема (< minQty или < minNotional) → закрываем позицию
    // целиком как обычный TP, а не залипаем в skip.
    if (isPartial && sellCheck.quantity <= 0 && sellCheck.dust === true) {
      isPartial = false;
      exitKind = 'take_profit';
      desiredTracked = tracked;
      sellCheck = computeSellQuantityRespectingMinNotional({
        freeBtc: freeBase,
        trackedBtc: desiredTracked,
        lot,
        markPriceQuote: markPrice,
        minNotionalQuote,
      });
    }

    const { quantity, skipReason, dust } = sellCheck;
    if (quantity <= 0) {
      // P0-1: вся позиция непродаваема (< minQty / < stepSize / < minNotional) —
      // закрываем как пыль вместо вечного tick_skip (дедлок). isPartial здесь
      // всегда false: доля-пыль выше уже переключилась на продажу целиком.
      if (dust && !isPartial) {
        await this.audit.log('warn', 'roundtrip_dust_below_min', {
          reason: 'dust',
          skipReason,
          tracked,
          markPrice,
          minNotionalQuote,
          quoteAsset,
          symbol,
        });
        return this.closeDustPosition({
          symbol,
          spotBaseUrl,
          baseAsset,
          quoteAsset,
          dustQty: tracked,
          markPrice,
          // M6: пыль-остаток бросается на балансе биржи → для учёта это
          // реализованный убыток ≈ её текущей стоимости, а не ровно 0.
          realizedPnl: -(tracked * markPrice),
          isTestnet,
          executionMode,
        });
      }
      // Не-пыль (напр. доля TP1 недоступна временно) — управляемый сбой
      // сопровождения, watchdog должен это увидеть (P3-1).
      await this.audit.log('warn', 'tick_skip', {
        reason: 'sell_qty_unavailable',
        skipReason,
        isPartial: isPartial ? 1 : 0,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
        managementFailed: true,
      };
    }

    // Интент создаётся ДО отправки ордера: дубликат ключа = повтор того же тика,
    // второй ордер не шлём.
    const intentKey = `spot-SELL-${this.hashKey(symbol, markPrice)}`;
    const { record: pendingIntent, created: intentCreated } =
      await this.orders.createIdempotent({
        idempotencyKey: intentKey,
        provider: 'binance_spot',
        side: 'SPOT_SELL_MARKET',
        status: 'PENDING',
        payload: {
          spot: {
            baseUrl: spotBaseUrl,
            symbol,
            side: 'SELL',
            quantity,
            baseAsset,
            quoteAsset,
          },
        } as Record<string, unknown>,
      });
    if (!intentCreated) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'duplicate_intent',
        intentKey,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    const placed = await this.binanceSpot.placeMarketOrder({
      symbol,
      side: 'SELL',
      quantity,
    });

    if (!placed.ok) {
      // K6: биржа отклонила SELL — учитываем в серии неудач (backoff/алерт).
      await this.registerSellFailure({
        symbol,
        spotBaseUrl,
        baseAsset,
        quoteAsset,
        exitKind,
        markPrice,
        avgEntry,
        tracked,
      });
      return this.recordFailedOrder({
        side: 'SELL',
        symbol,
        spotBaseUrl,
        baseAsset,
        quoteAsset,
        isTestnet,
        executionMode,
        error: placed.error,
        code: placed.code,
        category: placed.category,
        markPrice,
        intentId: pendingIntent.id,
      });
    }

    const sellOrderId = strField(placed.data, 'orderId');
    const sellOutcome =
      (placed.data['fillOutcome'] as SpotOrderFillOutcome | undefined) ??
      'unknown';
    if (sellOutcome === 'empty') {
      // Ордер завершён без исполнения — позиция не изменилась,
      // выход повторится на следующем тике.
      await this.orders.updateById(pendingIntent.id, {
        status: 'FAILED',
        payload: {
          spot: {
            baseUrl: spotBaseUrl,
            symbol,
            side: 'SELL',
            quantity,
            baseAsset,
            quoteAsset,
          },
          exchangeResponse: placed.data,
          error: 'order_not_filled',
        } as Record<string, unknown>,
      });
      await this.audit.log('warn', 'spot_order_not_filled', {
        symbol,
        side: 'SELL',
        orderId: sellOrderId,
      });
      // K6: не исполнилось — тоже неудача SELL (backoff/алерт при серии).
      await this.registerSellFailure({
        symbol,
        spotBaseUrl,
        baseAsset,
        quoteAsset,
        exitKind,
        markPrice,
        avgEntry,
        tracked,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }
    if (sellOutcome === 'unknown') {
      // Филл не подтверждён: монеты могли быть проданы — блокируемся и досверяем,
      // иначе следующий тик продаст то же количество ещё раз.
      return this.handleUnreconciledFill({
        intentId: pendingIntent.id,
        orderId: sellOrderId,
        side: 'SELL',
        symbol,
        spotBaseUrl,
        isTestnet,
        executionMode,
        baseAsset,
        quoteAsset,
        exchangeResponse: placed.data,
        diagnostic: strField(placed.data, 'diagnostic') || undefined,
        plan: {
          exitKind: exitKind ?? undefined,
          isPartial,
        },
      });
    }

    // K6: SELL исполнился — серия неудач по символу сброшена.
    this.resetSellFailures(symbol);

    const { executedQty, cumQuote } = parseFill(placed.data);
    // Комиссия SELL удерживается из выручки в quote — вычитаем из полученного,
    // иначе PnL завышен и anti-martingale/loss-streak считают убытки прибылью.
    const sellFeeRaw = parseFloat(strField(placed.data, 'cumExecFee'));
    const feeQuote =
      Number.isFinite(sellFeeRaw) && sellFeeRaw > 0
        ? sellFeeRaw
        : (cumQuote * feePct) / 100;
    const received = cumQuote - feeQuote;
    const costBasis = executedQty * avgEntry;
    const realizedEst = received - costBasis;

    const after = applySellFill({
      trackedBtc: tracked,
      avgEntryUsdt: avgEntry,
      soldBtc: executedQty,
    });

    // §5.1 п.1-2: если после продажи остаток непродаваем (< minQty / < minNotional),
    // это НЕ открытая позиция — закрываем целиком, иначе бот залипнет на пыли.
    const remainderIsDust = isDustPosition({
      trackedBase: after.trackedBtc,
      markPriceQuote: markPrice,
      lot,
      minNotionalQuote,
    });
    const positionClosed = after.trackedBtc <= 1e-12 || remainderIsDust;
    const keepOpen = !positionClosed;
    // Ротация/time-stop освобождают слот ради нового входа — длинный buy-кулдаун
    // после продажи для них не нужен (реэнтри самого символа всё равно закрыт
    // symbolCooldowns в onPositionClosed на 15 мин).
    const skipBuyCooldown = exitKind === 'rotation' || exitKind === 'time_stop';

    const partialKept = isPartial && keepOpen;
    // После TP1: SL переезжает в безубыток + покрытие комиссий круга. P0: база —
    // geoEntry (реальная fill-цена), чтобы безубыток остатка был от той же шкалы, что SL/TP.
    const newSlPrice = partialKept
      ? geoEntry * (1 + (2 * feePct) / 100)
      : keepOpen
        ? slPrice
        : 0;
    const newPeak = partialKept
      ? Math.max(peakMark, markPrice)
      : keepOpen
        ? peakMark
        : 0;
    const newTp1Price = keepOpen ? tp1Price : 0;
    const newTp2Price = keepOpen ? tp2Price : 0;
    const newTpPrice = keepOpen ? tpPrice : 0;
    const newTp1Done = partialKept ? true : keepOpen ? tp1Done : false;
    const newInitialStopDist = keepOpen ? initialStopDist : 0;
    const newTrail = keepOpen ? trailStop : 0;

    await this.persistState(symbol, {
      tracked: positionClosed ? 0 : after.trackedBtc,
      avgEntry: positionClosed ? 0 : after.avgEntryUsdt,
      // Частичная продажа не меняет fill-цену остатка; при закрытии — 0.
      avgFillPrice: positionClosed ? 0 : avgFillPrice,
      peakMark: newPeak,
      trailStop: newTrail,
      tpPrice: newTpPrice,
      slPrice: newSlPrice,
      tp1Price: newTp1Price,
      tp2Price: newTp2Price,
      tp1Done: newTp1Done,
      initialStopDist: newInitialStopDist,
      recordSellCooldown: positionClosed && !skipBuyCooldown,
      positionOpenedAt: positionClosed ? null : undefined,
      timeStopExtensionUsed: positionClosed ? false : timeStopExtensionUsed,
    });

    // Позиция полностью закрыта — снять активный символ (и забанить при убытке, если включён сканер).
    if (positionClosed) {
      await this.onPositionClosed(symbol, realizedEst);
      // Остаток-пыль после исполнения: уведомить владельца — монеты на балансе.
      if (remainderIsDust) {
        const dustValueUsdt = after.trackedBtc * markPrice;
        await this.audit.log('warn', 'roundtrip_dust_written_off', {
          symbol,
          dustQty: after.trackedBtc,
          dustValueUsdt,
          realizedPnl: realizedEst,
        });
        await this.orders.createIdempotent({
          idempotencyKey: `spot-dust-${symbol}-${Date.now()}`,
          provider: 'binance_spot',
          side: 'SPOT_SELL_MARKET',
          status: 'FAILED',
          payload: {
            spot: { baseUrl: spotBaseUrl, symbol, side: 'SELL', baseAsset },
            error:
              `Остаток ${after.trackedBtc} ${baseAsset} ≈ ` +
              `${dustValueUsdt.toFixed(2)} ${quoteAsset} ниже минимального ` +
              'ордера биржи и списан в пыль. Монеты остаются на балансе MEXC.',
          } as Record<string, unknown>,
        });
      }
    }

    const payload: SpotLivePayload = {
      spot: {
        baseUrl: spotBaseUrl,
        symbol,
        side: 'SELL',
        quantity,
        baseAsset,
        quoteAsset,
      },
      exchangeResponse: placed.data,
      roundtrip: {
        // При закрытии (в т.ч. остаток-пыль) фиксируем 0 — иначе loss-streak (P3-2)
        // не распознает полное закрытие по trackedBtcAfter.
        trackedBtcAfter: positionClosed ? 0 : after.trackedBtc,
        avgEntryUsdtAfter: positionClosed ? 0 : after.avgEntryUsdt,
        takeProfitPercent: isPartial ? effectiveTp1Pct : effectiveTp2Pct,
        markPrice,
        tpPriceUsdt: tp2Price > 0 ? tp2Price : tpPrice,
        tp1PriceUsdt: tp1Price,
        tp2PriceUsdt: tp2Price,
        slPriceUsdt: slPrice,
        trailingStopUsdt: trailStop,
        realizedPnlUsdtEstimate: realizedEst,
        feeUsdt: feeQuote,
        exitKind,
      },
    };

    const record = await this.orders.updateById(pendingIntent.id, {
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    await this.audit.log('info', 'spot_order_recorded', {
      orderIntentId: record.id,
      idempotencyKey: intentKey,
      symbol,
      orderId: placed.data['orderId'],
      side: 'SELL',
      exitKind,
      isPartial: isPartial ? 1 : 0,
    });

    return {
      ok: true,
      executionMode,
      orderCreated: true,
      order: record,
      isTestnet,
    };
  }

  private async tryOpenPosition(p: {
    symbol: string;
    spotBaseUrl: string;
    isTestnet: boolean;
    executionMode: string | undefined;
    markPrice: number;
    baseAsset: string;
    quoteAsset: string;
    lot: { minQty: number; stepSize: number };
    minNotionalQuote: number;
    quoteAssetPrecision: number;
    notionalCap: number;
    lastSellAt: Date | null;
  }): Promise<SimulationTickResult> {
    const {
      symbol,
      spotBaseUrl,
      isTestnet,
      executionMode,
      baseAsset,
      quoteAsset,
      lot,
      minNotionalQuote,
      quoteAssetPrecision,
      notionalCap,
      lastSellAt,
    } = p;

    const cooldownMs =
      this.config.get<number>('mexc.buyCooldownAfterSellMs') ?? 0;
    if (cooldownMs > 0 && lastSellAt != null) {
      const elapsed = Date.now() - lastSellAt.getTime();
      if (elapsed < cooldownMs) {
        await this.audit.log('info', 'tick_skip', {
          reason: 'cooldown_after_sell',
          elapsedMs: elapsed,
          cooldownMs,
          symbol,
        });
        return {
          ok: true,
          executionMode,
          orderCreated: false,
          order: null,
          isTestnet,
        };
      }
    }

    const regime = await this.regime.evaluateBuySetup(symbol);
    if (!regime.ok) {
      await this.audit.log('info', 'tick_skip_regime', {
        reason: regime.reason,
        diagnostics: regime.diagnostics,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    // Оборот 24ч нужен дважды: в контексте ИИ и в лимите ликвидности ниже.
    // Он и балансы независимы — идут параллельно, а не друг за другом.
    const [tick24, bal] = await Promise.all([
      this.binanceSpot.getTicker24hr(symbol),
      this.binanceSpot.getAccountBalances(),
    ]);
    const quoteVolume24h = tick24.ok
      ? tick24.volume * tick24.lastPrice
      : undefined;

    if (!bal.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'balance_failed',
        error: bal.error,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }
    const qRow = bal.balances.find((b) => b.asset === quoteAsset);
    const bRow = bal.balances.find((b) => b.asset === baseAsset);
    const freeQuote = qRow != null ? parseFloat(qRow.free) : 0;
    const lockQuote = qRow != null ? parseFloat(qRow.locked) : 0;
    const freeBase = bRow != null ? parseFloat(bRow.free) : 0;
    const lockBase = bRow != null ? parseFloat(bRow.locked) : 0;
    const equity =
      freeQuote + lockQuote + (freeBase + lockBase) * regime.markPrice;

    // Anti-martingale: риск растёт после прибыльных сделок и откатывается после убытка.
    const st = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const riskPercent = this.risk.getCurrentRiskPercent(st);

    const sizingFeePct =
      this.config.get<number>('strategy.spotTakerFeePercent') ?? 0;
    const sizingSlippagePct =
      this.config.get<number>('strategy.slippageBufferPercent') ?? 0;
    const riskNotional = this.risk.riskBasedNotional({
      equityUsdt: equity,
      slPercent: regime.slPercent,
      riskPercent,
      roundtripFeePercent: 2 * sizingFeePct,
      slippageBufferPercent: sizingSlippagePct,
    });
    // Потолок в долях эквити — растёт вместе с банком. Абсолютные лимиты
    // (MEXC_SPOT_MAX_QUOTE_USDT, MAX_NOTIONAL_USDT) применяются, только если заданы.
    const equityCap = this.risk.notionalCapForEquity(equity);
    const maxQuote = this.config.get<number>('mexc.spotMaxQuoteUsdt') ?? 0;
    const maxPosQuote =
      this.config.get<number>('mexc.roundtripMaxPositionUsdt') ?? 0;

    // Нулевой лимит = «выключен», а не «торговать на ноль» — в min такие не берём.
    const caps = [riskNotional, equityCap];
    if (notionalCap > 0) caps.push(notionalCap);
    if (maxQuote > 0) caps.push(maxQuote);
    if (maxPosQuote > 0) caps.push(maxPosQuote);

    // §5.3.2: потолок суммарной экспозиции портфеля. Считается ПОСЛЕ прочих
    // лимитов и до minNotional: если остаток бюджета меньше минимального лота,
    // сайзинг ниже сам даст skip.
    const exposurePct =
      this.config.get<number>('strategy.portfolioMaxExposurePercent') ?? 0;
    if (exposurePct > 0) {
      const used = await this.currentPortfolioExposureUsdt();
      const budget = portfolioExposureBudgetUsdt({
        equityUsdt: equity,
        usedUsdt: used,
        maxExposurePercent: exposurePct,
      });
      if (budget <= 0) {
        await this.audit.log('info', 'tick_skip', {
          reason: 'portfolio_exposure',
          symbol,
          usedUsdt: used,
          equityUsdt: equity,
          maxExposurePercent: exposurePct,
        });
        return {
          ok: true,
          executionMode,
          orderCreated: false,
          order: null,
          isTestnet,
        };
      }
      caps.push(budget);
    }
    // Округляем вниз до scale, который реально принимает MEXC для quoteOrderQty —
    // иначе биржа отвечает 'amount scale is invalid' и вход молча проваливается.
    const quoteOrderQty = floorToDecimals(
      Math.min(...caps),
      quoteAssetPrecision,
    );

    // Защита от низкой ликвидности: не заходим крупнее доли среднего 1h оборота
    // в quote (LIQUIDITY_VOL1H_CAP_PCT, раньше был захардкоженный 5%).
    const liquidityCapPct =
      this.config.get<number>('strategy.liquidityVol1hCapPct') ?? 5;
    if (liquidityCapPct > 0) {
      if (quoteVolume24h == null) {
        // Оборот 24ч недоступен (getTicker24hr упал) — лимит ликвидности не
        // проверить. Раньше это молчаливо пропускалось; теперь виден явный
        // warn, а вход всё равно разрешён — это не критичная блокировка (§3.2).
        await this.audit.log('warn', 'liquidity_check_skipped', {
          reason: 'quote_volume_24h_unavailable',
          symbol,
        });
      } else {
        const quoteVol1hAvg = quoteVolume24h / 24;
        const liquidityCap = (quoteVol1hAvg * liquidityCapPct) / 100;
        if (liquidityCap > 0 && quoteOrderQty > liquidityCap) {
          await this.audit.log('info', 'tick_skip', {
            reason: 'low_liquidity',
            quoteOrderQty,
            liquidityCap,
            liquidityCapPct,
            symbol,
          });
          return {
            ok: true,
            executionMode,
            orderCreated: false,
            order: null,
            isTestnet,
          };
        }
      }
    }

    const minNotional = Math.max(
      minNotionalQuote,
      this.risk.minOrderNotionalUsdt,
    );
    if (!(quoteOrderQty >= minNotional)) {
      await this.audit.log('info', 'tick_skip', {
        reason: 'notional_below_min',
        quoteOrderQty,
        minNotional,
        equity,
        riskPercent,
        slPercent: regime.slPercent,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }
    if (freeQuote < quoteOrderQty) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'insufficient_quote',
        freeQuote,
        need: quoteOrderQty,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    // ИИ — последний и самый дорогой фильтр: баланс, сайзинг, ликвидность и
    // minNotional уже проверены выше, платный запрос не сгорает впустую (§1.1).
    const btcTick =
      symbol === 'BTCUSDT'
        ? tick24
        : await this.binanceSpot.getTicker24hr('BTCUSDT');
    const btcChange24hPct = btcTick.ok ? btcTick.priceChangePercent : undefined;

    // P2-1: история сделок как контекст осторожности для ИИ (НЕ входит в ключ кэша).
    const aiHistory = await this.getRecentClosedTradesForAi(5, symbol);

    const aiDecision = await this.ai.confirmEntry({
      symbol,
      baseAsset,
      markPrice: regime.markPrice,
      recentTrades: aiHistory.trades,
      lastSymbolTrade: aiHistory.lastSymbolTrade,
      lossStreak: aiHistory.lossStreak,
      currentRiskPercent: riskPercent,
      ema20: regime.ema20,
      ema50: regime.ema50,
      ema200: regime.ema200,
      ema20_4h: regime.ema20_4h,
      ema50_4h: regime.ema50_4h,
      ema50Slope4h: regime.ema50Slope4h,
      rsi14: regime.rsi14,
      rsi14Prev: regime.rsi14Prev,
      adx14: regime.adx14,
      atr14: regime.atr,
      atrPercent: regime.atrPercent,
      slPercent: regime.slPercent,
      tp1Percent: regime.tp1Percent,
      tp2Percent: regime.tp2Percent,
      score: regime.score,
      pullbackDepthAtr: regime.pullbackDepthAtr,
      trend4hUp: regime.trend4hUp,
      recentCloses1h: regime.recentCloses1h,
      recentCloses4h: regime.recentCloses4h,
      lastVol1h: regime.lastVol1h,
      avgVol20: regime.avgVol20,
      volumeConfirmed: regime.volumeConfirmed,
      quoteVolume24h,
      btcChange24hPct,
      symbolChange24hPct: tick24.ok ? tick24.priceChangePercent : undefined,
      momentumSetup: (regime.scoreBreakdown?.breakout ?? 0) > 0,
      lastCandleOpenTime: regime.lastCandleOpenTime,
      // C1: единый источник порогов с механическими гейтами A1/A3 — промпт не
      // должен противоречить тому, что уже отсеял regime.
      chaseReturn24hPctThreshold: this.config.get<number>(
        'strategy.maxEntryReturn24hPct',
      ),
      rsiEntryMax: this.config.get<number>('strategy.rsiEntryMax'),
    });
    const lastClosedTradeLoss = await this.risk.wasLastClosedTradeLoss();
    const minConf = lastClosedTradeLoss
      ? (this.config.get<number>('ai.deepseek.minConfidenceAfterLoss') ?? 75)
      : (this.config.get<number>('ai.deepseek.minConfidence') ?? 60);

    // Журнал решений (30 дней): по нему считается качество фильтра — доля BUY/SKIP,
    // частота флагов и сопоставление «решение → фактический исход сделки».
    const aiDecisionId = await this.aiDecisions.record({
      symbol,
      decision: aiDecision,
    });

    // Каждое решение попадает в журнал: по нему /stats считает, какая доля входов
    // прошла через ИИ, а какая — мимо него (fail-open).
    // Снимок индикаторов на момент решения — тот же вектор, что у tick_skip_regime,
    // чтобы вошедшие и отклонённые сетапы можно было сравнивать по одним осям.
    await this.audit.log('info', 'ai_decision', {
      consulted: aiDecision.consulted,
      aiAction: aiDecision.action,
      confidence: aiDecision.confidence,
      reason: aiDecision.reason,
      flags: aiDecision.flags,
      news: aiDecision.news,
      sources: aiDecision.sources,
      minConfidence: minConf,
      strictAfterLoss: lastClosedTradeLoss,
      symbol,
      diagnostics: {
        markPrice: regime.markPrice,
        ema20: regime.ema20,
        ema50: regime.ema50,
        ema200: regime.ema200,
        ema20_4h: regime.ema20_4h,
        ema50_4h: regime.ema50_4h,
        ema50Slope4h: regime.ema50Slope4h,
        rsi14: regime.rsi14,
        rsi14Prev: regime.rsi14Prev,
        adx14: regime.adx14,
        atr: regime.atr,
        atrPercent: regime.atrPercent,
        trend4hUp: regime.trend4hUp,
        slPercent: regime.slPercent,
        tp1Percent: regime.tp1Percent,
        tp2Percent: regime.tp2Percent,
        score: regime.score,
        scoreBreakdown: regime.scoreBreakdown,
        quoteVolume24h,
        btcChange24hPct,
        symbolChange24hPct: tick24.ok ? tick24.priceChangePercent : undefined,
      },
    });

    // fail-closed: без живого ответа модели вход запрещён вовсе.
    if (!aiDecision.consulted && this.ai.isRequired()) {
      await this.audit.log('warn', 'tick_skip_ai', {
        reason: 'ai_unavailable_and_required',
        detail: aiDecision.reason,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    if (
      aiDecision.consulted &&
      (aiDecision.action === 'SKIP' || (aiDecision.confidence ?? 0) < minConf)
    ) {
      // Решение уже записано событием 'ai_decision' выше — второй лог тут
      // дублировал ту же SKIP-строку в аудите/log.json без новой информации.
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    // Slippage guard (до ордера): цена ушла от расчётной больше лимита —
    // сетап уже не тот, что оценивали стратегия и ИИ. Лимит масштабируется от
    // ATR% монеты (§5.3): фикс. процент был слишком свободен для BTC и слишком
    // туг для волатильных альтов. MAX_BUY_SLIPPAGE_PCT остаётся fallback'ом,
    // если ATR почему-то недоступен.
    const slippageAtrMult =
      this.config.get<number>('strategy.maxBuySlippageAtrMult') ?? 0.3;
    const fixedSlippagePct =
      this.config.get<number>('strategy.maxBuySlippagePercent') ?? 0.5;
    const atrBasedSlippagePct =
      slippageAtrMult > 0 &&
      Number.isFinite(regime.atrPercent) &&
      regime.atrPercent > 0
        ? regime.atrPercent * slippageAtrMult
        : 0;
    const maxSlippagePct =
      atrBasedSlippagePct > 0 ? atrBasedSlippagePct : fixedSlippagePct;
    if (maxSlippagePct > 0 && regime.markPrice > 0) {
      const tickNow = await this.binanceSpot.getTickerPrice(symbol);
      if (tickNow.ok) {
        const movePct =
          ((tickNow.price - regime.markPrice) / regime.markPrice) * 100;
        if (movePct > maxSlippagePct) {
          await this.audit.log('info', 'tick_skip', {
            reason: 'price_moved',
            expected: regime.markPrice,
            current: tickNow.price,
            movePct,
            maxSlippagePct,
            symbol,
          });
          return {
            ok: true,
            executionMode,
            orderCreated: false,
            order: null,
            isTestnet,
          };
        }
      }
    }

    // Интент создаётся ДО отправки ордера: идемпотентность защищает от
    // повторного ордера, а не только от повторной записи в БД.
    const intentKey = `spot-BUY-${this.hashKey(symbol, regime.markPrice)}`;
    const { record: pendingIntent, created: intentCreated } =
      await this.orders.createIdempotent({
        idempotencyKey: intentKey,
        provider: 'binance_spot',
        side: 'SPOT_BUY_MARKET',
        status: 'PENDING',
        payload: {
          spot: {
            baseUrl: spotBaseUrl,
            symbol,
            side: 'BUY',
            quoteOrderQty,
            baseAsset,
            quoteAsset,
          },
        } as Record<string, unknown>,
      });
    if (!intentCreated) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'duplicate_intent',
        intentKey,
        symbol,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }

    // P2.1 (SELL_FIX_PLAN §4): BUY по base-quantity вместо quoteOrderQty — меньше
    // пыли от грубого stepSize. floor учитывает комиссию (удерживается в base),
    // чтобы после списания fee трекаемый остаток попадал ближе к шагу лота.
    // По умолчанию ВЫКЛ (см. strategy.buyByBaseQtyEnabled); fallback на
    // quoteOrderQty, если план по base-qty вышел нулевым (позиция мельче шага).
    const buyByBaseQtyEnabled =
      this.config.get<boolean>('strategy.buyByBaseQtyEnabled') ?? false;
    const plannedBaseQty =
      buyByBaseQtyEnabled && regime.markPrice > 0
        ? floorToLotSize(
            (quoteOrderQty / regime.markPrice) * (1 - sizingFeePct / 100),
            lot.stepSize,
          )
        : 0;

    const placed = await this.binanceSpot.placeMarketOrder(
      plannedBaseQty > 0
        ? { symbol, side: 'BUY', quantity: plannedBaseQty }
        : { symbol, side: 'BUY', quoteOrderQty },
    );
    if (!placed.ok) {
      return this.recordFailedOrder({
        side: 'BUY',
        symbol,
        spotBaseUrl,
        baseAsset,
        quoteAsset,
        isTestnet,
        executionMode,
        error: placed.error,
        code: placed.code,
        category: placed.category,
        markPrice: regime.markPrice,
        intentId: pendingIntent.id,
      });
    }

    const buyOrderId = strField(placed.data, 'orderId');
    const buyOutcome =
      (placed.data['fillOutcome'] as SpotOrderFillOutcome | undefined) ??
      'unknown';
    if (buyOutcome === 'empty') {
      // Биржа завершила market-ордер без исполнения — деньги не потрачены.
      await this.orders.updateById(pendingIntent.id, {
        status: 'FAILED',
        payload: {
          spot: {
            baseUrl: spotBaseUrl,
            symbol,
            side: 'BUY',
            quoteOrderQty,
            baseAsset,
            quoteAsset,
          },
          exchangeResponse: placed.data,
          error: 'order_not_filled',
        } as Record<string, unknown>,
      });
      await this.audit.log('warn', 'spot_order_not_filled', {
        symbol,
        side: 'BUY',
        orderId: buyOrderId,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: false,
        order: null,
        isTestnet,
      };
    }
    if (buyOutcome === 'unknown') {
      // Филл не подтверждён: деньги могли быть потрачены — блокируемся и досверяем.
      return this.handleUnreconciledFill({
        intentId: pendingIntent.id,
        orderId: buyOrderId,
        side: 'BUY',
        symbol,
        spotBaseUrl,
        isTestnet,
        executionMode,
        baseAsset,
        quoteAsset,
        exchangeResponse: placed.data,
        diagnostic: strField(placed.data, 'diagnostic') || undefined,
        plan: {
          markPrice: regime.markPrice,
          slPercent: regime.slPercent,
          tp1Percent: regime.tp1Percent,
          tp2Percent: regime.tp2Percent,
        },
      });
    }

    const { executedQty, cumQuote } = parseFill(placed.data);
    // Комиссия BUY удерживается в base-монете: реально доступно меньше executedQty,
    // а средняя цена входа включает комиссию (costBasis = потраченный quote).
    const buyFeePct =
      this.config.get<number>('strategy.spotTakerFeePercent') ?? 0;
    const buyFeeRaw = parseFloat(strField(placed.data, 'cumExecFee'));
    const buyFeeBase =
      Number.isFinite(buyFeeRaw) && buyFeeRaw > 0
        ? buyFeeRaw
        : (executedQty * buyFeePct) / 100;
    const netBase = Math.max(0, executedQty - buyFeeBase);
    // P1-4/§5.1 п.3: как позицию учитываем только floor к stepSize. Остаток
    // (netBase − floored) непродаваем и сразу списывается в пыль — его стоимость
    // уже в costBasis (cumQuote), поэтому PnL честный, а полный SELL всегда
    // кратен шагу и не оставляет залипающего хвоста. Fallback на netBase, если
    // объём меньше одного шага (не должно происходить при min notional).
    const trackedBase = floorToLotSize(netBase, lot.stepSize);
    const buyDustBase = trackedBase > 0 ? netBase - trackedBase : 0;
    if (buyDustBase > 0) {
      await this.audit.log('info', 'buy_dust_written_off', {
        symbol,
        buyDustBase,
        stepSize: lot.stepSize,
      });
    }
    const fill = applyBuyFill({
      trackedBtc: 0,
      avgEntryUsdt: 0,
      executedBtc: trackedBase > 0 ? trackedBase : netBase,
      quoteUsdtSpent: cumQuote,
    });

    const entry = fill.avgEntryUsdt;

    // Slippage guard (после филла): фактическая средняя цена против расчётной.
    const avgFillPrice = executedQty > 0 ? cumQuote / executedQty : NaN;
    const buySlippagePct =
      Number.isFinite(avgFillPrice) && regime.markPrice > 0
        ? ((avgFillPrice - regime.markPrice) / regime.markPrice) * 100
        : 0;
    if (maxSlippagePct > 0 && buySlippagePct > maxSlippagePct * 3) {
      // Экстремальное проскальзывание: немедленный выход — вошли совсем не по той цене.
      const exited = await this.exitOnExtremeSlippage({
        symbol,
        spotBaseUrl,
        isTestnet,
        executionMode,
        baseAsset,
        quoteAsset,
        lot,
        minNotionalQuote,
        entry,
        trackedBtc: fill.trackedBtc,
        avgFillPrice,
        slippagePct: buySlippagePct,
        maxSlippagePct,
        feePct: buyFeePct,
        intentId: pendingIntent.id,
      });
      if (exited) return exited;
      // Продать не удалось — позиция остаётся под обычным сопровождением SL/TP.
    } else if (maxSlippagePct > 0 && buySlippagePct > maxSlippagePct) {
      await this.audit.log('warn', 'buy_slippage_exceeded', {
        symbol,
        expected: regime.markPrice,
        actual: avgFillPrice,
        slippagePct: buySlippagePct,
        maxSlippagePct,
      });
    }
    // P2-3: ИИ мог предложить поправку геометрии выхода (множители ATR). ИИ
    // только предлагает — clampAiExitParams зажимает в безопасные рамки и
    // проверяет инварианты R:R; при нарушении откат к дефолтам конфига.
    let slPercent = regime.slPercent;
    let tp1Percent = regime.tp1Percent;
    let tp2Percent = regime.tp2Percent;
    const clampedMults = clampAiExitParams({
      proposed: {
        slAtrMult: aiDecision.slAtrMult ?? null,
        tp1AtrMult: aiDecision.tp1AtrMult ?? null,
        tp2AtrMult: aiDecision.tp2AtrMult ?? null,
      },
      defaults: {
        slAtrMult: this.config.get<number>('strategy.atrSlMult') ?? 1.0,
        tp1AtrMult: this.config.get<number>('strategy.atrTp1Mult') ?? 1.5,
        tp2AtrMult: this.config.get<number>('strategy.atrTp2Mult') ?? 3.5,
      },
    });
    if (clampedMults.applied && regime.atr > 0 && regime.markPrice > 0) {
      const atrPctOfMark = (regime.atr / regime.markPrice) * 100;
      const proposedSlPct = clampedMults.slAtrMult * atrPctOfMark;
      const maxSlPct = this.config.get<number>('strategy.maxSlPercent') ?? 0;
      if (maxSlPct > 0 && proposedSlPct > maxSlPct) {
        // Итоговый SL шире потолка — не двигаем геометрию, оставляем дефолт стратегии.
        await this.audit.log('warn', 'ai_exit_params_rejected', {
          symbol,
          reason: 'sl_over_max',
          proposedSlPercent: proposedSlPct,
          maxSlPct,
        });
      } else {
        slPercent = proposedSlPct;
        tp1Percent = clampedMults.tp1AtrMult * atrPctOfMark;
        tp2Percent = clampedMults.tp2AtrMult * atrPctOfMark;
        await this.audit.log('info', 'ai_exit_params', {
          symbol,
          proposed: {
            sl: aiDecision.slAtrMult,
            tp1: aiDecision.tp1AtrMult,
            tp2: aiDecision.tp2AtrMult,
          },
          applied: {
            sl: clampedMults.slAtrMult,
            tp1: clampedMults.tp1AtrMult,
            tp2: clampedMults.tp2AtrMult,
          },
          slPercent,
          tp1Percent,
          tp2Percent,
        });
      }
    }
    // P0 (SELL_FIX_PLAN §2): геометрия выхода строится от РЕАЛЬНОЙ цены исполнения
    // (avgFillPrice = cumQuote/executedQty), а не от entry (= cost basis на
    // УМЕНЬШЕННОЕ пылью/комиссией количество). entry остаётся avgEntry только для
    // realized PnL. Fallback на entry, если avgFillPrice почему-то невалиден.
    const geoEntry =
      Number.isFinite(avgFillPrice) && avgFillPrice > 0 ? avgFillPrice : entry;
    const slPrice = geoEntry * (1 - slPercent / 100);
    const tp1Price = geoEntry * (1 + tp1Percent / 100);
    const tp2Price = geoEntry * (1 + tp2Percent / 100);
    const initialStopDist = Math.max(0, geoEntry - slPrice);

    await this.persistState(symbol, {
      tracked: fill.trackedBtc,
      avgEntry: entry,
      avgFillPrice: geoEntry,
      // §5.4.5: риск фиксируется снимком на входе — закрытие чужой сделки
      // сдвинет глобальный currentRiskPercent, но не эту позицию.
      riskPercentAtOpen: riskPercent,
      // Пик сеем реальной ценой входа, а не завышенным entry — иначе emergency-
      // просадка «от пика» ложно ближе сразу после открытия.
      peakMark: geoEntry,
      trailStop: 0,
      // legacy tpPrice заполняем дальней целью — для отображения и AuditLog.
      tpPrice: tp2Price,
      slPrice,
      tp1Price,
      tp2Price,
      tp1Done: false,
      initialStopDist,
      recordSellCooldown: false,
      // Отметка открытия позиции — для time-stop (§6.2) и ротации (P2-4).
      positionOpenedAt: new Date(),
      timeStopExtensionUsed: false,
    });
    // Символ управляемой позиции всегда фиксируется здесь — вне зависимости
    // от SCANNER_ENABLED, чтобы смена конфигурации не подменила монету (§2.1).
    await this.setActiveSymbol(symbol);

    const payload: SpotLivePayload = {
      spot: {
        baseUrl: spotBaseUrl,
        symbol,
        side: 'BUY',
        quoteOrderQty,
        baseAsset,
        quoteAsset,
      },
      exchangeResponse: placed.data,
      roundtrip: {
        trackedBtcAfter: fill.trackedBtc,
        avgEntryUsdtAfter: entry,
        takeProfitPercent: tp2Percent,
        markPrice: regime.markPrice,
        tpPriceUsdt: tp2Price,
        tp1PriceUsdt: tp1Price,
        tp2PriceUsdt: tp2Price,
        slPriceUsdt: slPrice,
        trailingStopUsdt: 0,
        feeBaseQty: buyFeeBase,
        feeUsdtEstimate: buyFeeBase * geoEntry,
        slippagePct: buySlippagePct,
        // Компактный снимок сетапа на входе — без scoreBreakdown/свечей (тот
        // полный вектор уже лежит в audit-событии ai_decision.diagnostics).
        entrySnapshot: {
          adx14: regime.adx14,
          rsi14: regime.rsi14,
          atrPercent: regime.atrPercent,
          returnPct24h: regime.returnPct24h,
          markAboveEma20Atr: regime.markAboveEma20Atr,
          score: regime.score,
          trend4hUp: regime.trend4hUp,
          btcChange24hPct,
        },
      },
      ai: {
        consulted: aiDecision.consulted,
        action: aiDecision.action,
        confidence: aiDecision.confidence,
        reason: aiDecision.reason,
      },
    };

    const record = await this.orders.updateById(pendingIntent.id, {
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    // Связка «решение ИИ → сделка»: без неё пост-анализ не отличит BUY, дошедший
    // до ордера, от BUY, отсечённого слиппедж-гардом или min notional.
    if (aiDecisionId != null) {
      await this.aiDecisions.linkOrderIntent(aiDecisionId, record.id);
    }
    await this.audit.log('info', 'spot_order_recorded', {
      orderIntentId: record.id,
      idempotencyKey: intentKey,
      symbol,
      orderId: placed.data['orderId'],
      side: 'BUY',
      slippagePct: buySlippagePct,
      ai: aiDecision.consulted ? aiDecision.action : null,
      confidence: aiDecision.confidence,
    });

    return {
      entrySetup: {
        rsi14: regime.rsi14,
        markAboveEma20Atr: regime.markAboveEma20Atr,
        atrPercent: regime.atrPercent,
        returnPct24h: regime.returnPct24h,
      },
      ok: true,
      executionMode,
      orderCreated: true,
      order: record,
      isTestnet,
    };
  }

  private async recordFailedOrder(args: {
    side: 'BUY' | 'SELL';
    symbol: string;
    spotBaseUrl: string;
    baseAsset: string;
    quoteAsset: string;
    isTestnet: boolean;
    executionMode: string | undefined;
    error: string;
    code: number | undefined;
    category?: string;
    markPrice: number;
    /** PENDING-интент, созданный до отправки ордера — переводится в FAILED. */
    intentId?: string;
  }): Promise<SimulationTickResult> {
    const {
      side,
      symbol,
      spotBaseUrl,
      baseAsset,
      quoteAsset,
      isTestnet,
      executionMode,
      error,
      code,
      category,
      markPrice,
      intentId,
    } = args;

    const payload: SpotLivePayload = {
      spot: {
        baseUrl: spotBaseUrl,
        symbol,
        side,
        baseAsset,
        quoteAsset,
      },
      error,
      code,
    };

    await this.audit.log('error', 'spot_order_failed', {
      error,
      code,
      category,
      symbol,
    });

    if (intentId != null) {
      const failed = await this.orders.updateById(intentId, {
        status: 'FAILED',
        payload: payload as Record<string, unknown>,
      });
      return {
        ok: true,
        executionMode,
        orderCreated: true,
        order: failed,
        isTestnet,
      };
    }

    const failId = createHash('sha256')
      .update(`spot-${side}-fail-${symbol}-${markPrice}-${Date.now()}`)
      .digest('hex')
      .slice(0, 32);
    const now = new Date();
    const failed = await this.drizzle.db
      .insert(orderIntent)
      .values({
        id: randomUUID(),
        idempotencyKey: failId,
        provider: 'binance_spot',
        side: `SPOT_${side}_MARKET`,
        status: 'FAILED',
        payload: payload as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .then((r) => r[0]);
    return {
      ok: true,
      executionMode,
      orderCreated: true,
      order: failed,
      isTestnet,
    };
  }

  /**
   * Fill не подтверждён: ордер мог исполниться, а мог и нет. Сделку НЕ считаем
   * завершённой: интент → UNRECONCILED, бот жёстко блокируется (kill-switch),
   * ордер досверяется по orderId на следующих тиках.
   */
  private async handleUnreconciledFill(p: {
    intentId: string;
    orderId: string;
    side: 'BUY' | 'SELL';
    symbol: string;
    spotBaseUrl: string;
    isTestnet: boolean;
    executionMode: string | undefined;
    baseAsset: string;
    quoteAsset: string;
    exchangeResponse: Record<string, unknown>;
    /** Причина, по которой первичный опрос филла не подтвердился (для аудита). */
    diagnostic?: string;
    plan?: NonNullable<SpotLivePayload['unreconciled']>['plan'];
  }): Promise<SimulationTickResult> {
    const payload: SpotLivePayload = {
      spot: {
        baseUrl: p.spotBaseUrl,
        symbol: p.symbol,
        side: p.side,
        baseAsset: p.baseAsset,
        quoteAsset: p.quoteAsset,
      },
      exchangeResponse: p.exchangeResponse,
      unreconciled: {
        orderId: p.orderId,
        side: p.side,
        symbol: p.symbol,
        plan: p.plan,
      },
    };
    const record = await this.orders.updateById(p.intentId, {
      status: 'UNRECONCILED',
      payload: payload as Record<string, unknown>,
    });
    await this.blockForUnreconciled();
    // §5.4.1: гейт входов глобальный, но «грязная» здесь ровно одна позиция —
    // помечаем её, чтобы остальные продолжали сопровождаться. Для BUY строки
    // может ещё не быть (fill не досверен) — setStatus тогда никого не тронет.
    await this.positions.setStatus(p.symbol, 'reconcile_pending');
    await this.audit.log('error', 'spot_fill_unreconciled', {
      orderIntentId: record.id,
      orderId: p.orderId,
      side: p.side,
      symbol: p.symbol,
      diagnostic: p.diagnostic ?? null,
    });
    return {
      ok: true,
      executionMode: p.executionMode,
      orderCreated: true,
      order: record,
      isTestnet: p.isTestnet,
    };
  }

  private async blockForUnreconciled() {
    const now = new Date();
    await this.drizzle.db
      .update(botState)
      .set({
        blockedReason: 'unreconciled_fill',
        blockedAt: now,
        updatedAt: now,
      })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  private async clearUnreconciledBlock(resolution: string) {
    // Сверка обрабатывает по одному интенту за тик. Если «неизвестными» стали
    // ордера сразу двух позиций, снятие блока после первого осиротило бы второй
    // интент: его позиция навсегда осталась бы в reconcile_pending.
    const remaining = await this.drizzle.db
      .select({ id: orderIntent.id })
      .from(orderIntent)
      .where(eq(orderIntent.status, 'UNRECONCILED'))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (remaining) {
      await this.audit.log('info', 'unreconciled_block_kept', {
        resolution,
        pendingOrderIntentId: remaining.id,
      });
      return;
    }

    const now = new Date();
    await this.drizzle.db
      .update(botState)
      .set({ blockedReason: null, blockedAt: null, updatedAt: now })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.audit.log('info', 'unreconciled_fill_resolved', { resolution });
  }

  /**
   * PENDING-интенты старше порога = краш между отправкой ордера и записью
   * результата. Проверить исполнение нечем (orderId не сохранился) — блокируемся
   * до ручной сверки. Возвращает true, если блокировка поставлена.
   */
  private async failStalePendingIntents(): Promise<boolean> {
    const staleBefore = new Date(Date.now() - 5 * 60_000);
    const stale = await this.drizzle.db
      .select()
      .from(orderIntent)
      .where(
        and(
          eq(orderIntent.status, 'PENDING'),
          lt(orderIntent.createdAt, staleBefore),
        ),
      )
      .limit(5);
    if (stale.length === 0) return false;

    for (const row of stale) {
      await this.orders.updateById(row.id, {
        status: 'FAILED',
        payload: {
          ...((row.payload as Record<string, unknown> | null) ?? {}),
          error: 'stale_pending_crash',
        },
      });
    }
    await this.blockForUnreconciled();
    await this.audit.log('error', 'stale_pending_intents_blocked', {
      count: stale.length,
      ids: stale.map((r) => r.id),
    });
    return true;
  }

  /**
   * Досверка неподтверждённого ордера по orderId. filled → восстановить позицию
   * (BUY) или завершить выход (SELL) и снять блок; empty → интент FAILED и снять
   * блок; unknown/ошибка — остаёмся заблокированными до следующего тика.
   */
  private async reconcileUnconfirmedFill(
    st: BotStateRow,
    base: {
      spotBaseUrl: string;
      isTestnet: boolean;
      executionMode: string | undefined;
    },
  ): Promise<SimulationTickResult> {
    const intent = await this.drizzle.db
      .select()
      .from(orderIntent)
      .where(eq(orderIntent.status, 'UNRECONCILED'))
      .orderBy(desc(orderIntent.createdAt))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (!intent) {
      // Блок стоит, а сверять нечего (stale PENDING) — только ручная разблокировка.
      await this.audit.log('warn', 'unreconciled_block_manual_only', {});
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const pl = intent.payload as SpotLivePayload | null;
    const u = pl?.unreconciled;
    if (!u?.orderId || !u.symbol || !u.side) {
      await this.audit.log('warn', 'unreconciled_intent_invalid', {
        orderIntentId: intent.id,
      });
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const fill = await this.binanceSpot.getOrderFill(
      u.symbol,
      u.orderId,
      u.side,
    );
    if (!fill.ok || fill.outcome === 'unknown') {
      await this.audit.log('warn', 'unreconciled_still_unknown', {
        orderIntentId: intent.id,
        orderId: u.orderId,
        error: fill.ok ? (fill.diagnostic ?? null) : fill.error,
      });
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    if (fill.outcome === 'empty') {
      await this.orders.updateById(intent.id, {
        status: 'FAILED',
        payload: {
          ...((intent.payload as Record<string, unknown> | null) ?? {}),
          error: 'order_not_filled',
        },
      });
      await this.clearUnreconciledBlock('order_not_filled');
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const executedQty = parseFloat(fill.cumExecQty);
    const cumQuote = parseFloat(fill.cumExecValue);
    const feeRaw = parseFloat(fill.cumExecFee);
    const feePct = this.config.get<number>('strategy.spotTakerFeePercent') ?? 0;
    if (!(executedQty > 0) || !(cumQuote > 0)) {
      await this.audit.log('warn', 'unreconciled_fill_invalid', {
        orderIntentId: intent.id,
      });
      return this.skipResult(base.executionMode, base.isTestnet);
    }

    const exchangeResponse: Record<string, unknown> = {
      orderId: u.orderId,
      executedQty: fill.cumExecQty,
      cummulativeQuoteQty: fill.cumExecValue,
      avgPrice: fill.avgPrice,
      cumExecFee: fill.cumExecFee,
    };

    if (u.side === 'BUY') {
      const feeBase =
        Number.isFinite(feeRaw) && feeRaw > 0
          ? feeRaw
          : (executedQty * feePct) / 100;
      const bought = applyBuyFill({
        trackedBtc: 0,
        avgEntryUsdt: 0,
        executedBtc: Math.max(0, executedQty - feeBase),
        quoteUsdtSpent: cumQuote,
      });
      const entry = bought.avgEntryUsdt;
      // P0: геометрия — от реальной цены исполнения (cumQuote/executedQty),
      // entry остаётся cost basis для PnL. Fallback на entry при невалиде.
      const geoEntry = executedQty > 0 ? cumQuote / executedQty : entry;
      const slPct = u.plan?.slPercent ?? 0;
      const tp1Pct = u.plan?.tp1Percent ?? 0;
      const tp2Pct = u.plan?.tp2Percent ?? 0;
      const slPrice = slPct > 0 ? geoEntry * (1 - slPct / 100) : 0;
      const tp1Price = tp1Pct > 0 ? geoEntry * (1 + tp1Pct / 100) : 0;
      const tp2Price = tp2Pct > 0 ? geoEntry * (1 + tp2Pct / 100) : 0;
      await this.persistState(u.symbol, {
        tracked: bought.trackedBtc,
        avgEntry: entry,
        avgFillPrice: geoEntry,
        peakMark: geoEntry,
        trailStop: 0,
        tpPrice: tp2Price,
        slPrice,
        tp1Price,
        tp2Price,
        tp1Done: false,
        initialStopDist: Math.max(0, geoEntry - slPrice),
        recordSellCooldown: false,
        // Досверенный BUY — это открытие позиции: отметка нужна для time-stop,
        // иначе восстановленная сделка висела бы без дедлайна.
        positionOpenedAt: new Date(),
        timeStopExtensionUsed: false,
        riskPercentAtOpen: this.risk.getCurrentRiskPercent(st),
      });
      await this.positions.setStatus(u.symbol, 'open');

      const payload: SpotLivePayload = {
        spot: pl?.spot ?? {
          baseUrl: base.spotBaseUrl,
          symbol: u.symbol,
          side: 'BUY',
        },
        exchangeResponse,
        roundtrip: {
          trackedBtcAfter: bought.trackedBtc,
          avgEntryUsdtAfter: entry,
          takeProfitPercent: tp2Pct,
          markPrice: u.plan?.markPrice ?? entry,
          tpPriceUsdt: tp2Price,
          tp1PriceUsdt: tp1Price,
          tp2PriceUsdt: tp2Price,
          slPriceUsdt: slPrice,
          trailingStopUsdt: 0,
        },
      };
      const record = await this.orders.updateById(intent.id, {
        status: 'EXECUTED',
        payload: payload as Record<string, unknown>,
      });
      await this.clearUnreconciledBlock('buy_recovered');
      await this.audit.log('info', 'unreconciled_buy_recovered', {
        orderIntentId: record.id,
        symbol: u.symbol,
        entry,
        tracked: bought.trackedBtc,
      });
      return {
        ok: true,
        executionMode: base.executionMode,
        orderCreated: true,
        order: record,
        isTestnet: base.isTestnet,
      };
    }

    // SELL: завершаем выход по данным филла и текущему состоянию позиции.
    const pos = await this.positions.findBySymbol(u.symbol);
    const tracked = pos?.qtyBase ?? 0;
    const avgEntry = pos?.avgEntryUsdt ?? 0;
    const avgFillPrice = pos?.avgFillPriceUsdt ?? 0;
    const geoEntry = avgFillPrice > 0 ? avgFillPrice : avgEntry;
    const feeQuote =
      Number.isFinite(feeRaw) && feeRaw > 0
        ? feeRaw
        : (cumQuote * feePct) / 100;
    const realizedEst = cumQuote - feeQuote - executedQty * avgEntry;
    const after = applySellFill({
      trackedBtc: tracked,
      avgEntryUsdt: avgEntry,
      soldBtc: executedQty,
    });
    const stillOpen = after.trackedBtc > 1e-12;
    const wasPartial = Boolean(u.plan?.isPartial) && stillOpen;
    await this.persistState(u.symbol, {
      tracked: stillOpen ? after.trackedBtc : 0,
      avgEntry: stillOpen ? after.avgEntryUsdt : 0,
      avgFillPrice: stillOpen ? avgFillPrice : 0,
      peakMark: stillOpen ? (pos?.peakMarkUsdt ?? 0) : 0,
      trailStop: stillOpen ? (pos?.trailingStopUsdt ?? 0) : 0,
      tpPrice: stillOpen ? (pos?.tpPriceUsdt ?? 0) : 0,
      // После частичного TP1 стоп переезжает в безубыток + комиссии круга
      // (база — реальная fill-цена, как и вся геометрия после P0).
      slPrice: wasPartial
        ? geoEntry * (1 + (2 * feePct) / 100)
        : stillOpen
          ? (pos?.slPriceUsdt ?? 0)
          : 0,
      tp1Price: stillOpen ? (pos?.tp1PriceUsdt ?? 0) : 0,
      tp2Price: stillOpen ? (pos?.tp2PriceUsdt ?? 0) : 0,
      tp1Done: wasPartial ? true : stillOpen ? (pos?.tp1Done ?? false) : false,
      initialStopDist: stillOpen ? (pos?.initialStopDistUsdt ?? 0) : 0,
      recordSellCooldown: !stillOpen,
      timeStopExtensionUsed: stillOpen
        ? (pos?.timeStopExtensionUsed ?? false)
        : false,
    });
    // Позиция досверена — снимаем пометку reconcile_pending, если остаток жив.
    if (stillOpen) await this.positions.setStatus(u.symbol, 'open');
    if (!stillOpen) {
      await this.onPositionClosed(u.symbol, realizedEst);
    }

    const payload: SpotLivePayload = {
      spot: pl?.spot ?? {
        baseUrl: base.spotBaseUrl,
        symbol: u.symbol,
        side: 'SELL',
      },
      exchangeResponse,
      roundtrip: {
        trackedBtcAfter: after.trackedBtc,
        avgEntryUsdtAfter: after.avgEntryUsdt,
        takeProfitPercent: 0,
        markPrice: executedQty > 0 ? cumQuote / executedQty : 0,
        realizedPnlUsdtEstimate: realizedEst,
        exitKind: u.plan?.exitKind,
      },
    };
    const record = await this.orders.updateById(intent.id, {
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    await this.clearUnreconciledBlock('sell_recovered');
    await this.audit.log('info', 'unreconciled_sell_recovered', {
      orderIntentId: record.id,
      symbol: u.symbol,
      realizedEst,
      stillOpen: stillOpen ? 1 : 0,
    });
    return {
      ok: true,
      executionMode: base.executionMode,
      orderCreated: true,
      order: record,
      isTestnet: base.isTestnet,
    };
  }

  /**
   * Аварийный выход при экстремальном проскальзывании BUY (>3× лимита):
   * позиция куплена совсем не по той цене, что оценивали стратегия и ИИ.
   * Возвращает результат тика при успешной продаже, null — если продать
   * не удалось (позиция остаётся под обычным сопровождением SL/TP).
   */
  private async exitOnExtremeSlippage(p: {
    symbol: string;
    spotBaseUrl: string;
    isTestnet: boolean;
    executionMode: string | undefined;
    baseAsset: string;
    quoteAsset: string;
    lot: { minQty: number; stepSize: number };
    minNotionalQuote: number;
    entry: number;
    trackedBtc: number;
    avgFillPrice: number;
    slippagePct: number;
    maxSlippagePct: number;
    feePct: number;
    intentId: string;
  }): Promise<SimulationTickResult | null> {
    await this.audit.log('error', 'buy_slippage_extreme', {
      symbol: p.symbol,
      avgFillPrice: p.avgFillPrice,
      slippagePct: p.slippagePct,
      maxSlippagePct: p.maxSlippagePct,
    });

    const sellCheck = computeSellQuantityRespectingMinNotional({
      freeBtc: p.trackedBtc,
      trackedBtc: p.trackedBtc,
      lot: p.lot,
      markPriceQuote: p.avgFillPrice,
      minNotionalQuote: p.minNotionalQuote,
    });
    if (sellCheck.quantity <= 0) return null;

    const sold = await this.binanceSpot.placeMarketOrder({
      symbol: p.symbol,
      side: 'SELL',
      quantity: sellCheck.quantity,
    });
    if (
      !sold.ok ||
      ((sold.data['fillOutcome'] as SpotOrderFillOutcome | undefined) ??
        'unknown') !== 'filled'
    ) {
      // Не удалось подтвердить продажу — не гадаем: позиция остаётся учтённой,
      // расхождение поймает balance-divergence проверка на следующих тиках.
      await this.audit.log('warn', 'buy_slippage_exit_failed', {
        symbol: p.symbol,
      });
      return null;
    }

    const { executedQty, cumQuote } = parseFill(sold.data);
    const sellFeeRaw = parseFloat(strField(sold.data, 'cumExecFee'));
    const sellFee =
      Number.isFinite(sellFeeRaw) && sellFeeRaw > 0
        ? sellFeeRaw
        : (cumQuote * p.feePct) / 100;
    const realized = cumQuote - sellFee - executedQty * p.entry;

    await this.persistState(p.symbol, {
      tracked: 0,
      avgEntry: 0,
      peakMark: 0,
      trailStop: 0,
      tpPrice: 0,
      slPrice: 0,
      tp1Price: 0,
      tp2Price: 0,
      tp1Done: false,
      initialStopDist: 0,
      avgFillPrice: 0,
      recordSellCooldown: true,
      timeStopExtensionUsed: false,
    });
    await this.onPositionClosed(p.symbol, realized);

    const payload: SpotLivePayload = {
      spot: {
        baseUrl: p.spotBaseUrl,
        symbol: p.symbol,
        side: 'SELL',
        quantity: sellCheck.quantity,
        baseAsset: p.baseAsset,
        quoteAsset: p.quoteAsset,
      },
      exchangeResponse: sold.data,
      roundtrip: {
        trackedBtcAfter: 0,
        avgEntryUsdtAfter: 0,
        takeProfitPercent: 0,
        markPrice: p.avgFillPrice,
        realizedPnlUsdtEstimate: realized,
        exitKind: 'slippage_exit',
      },
    };
    const record = await this.orders.updateById(p.intentId, {
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    return {
      ok: true,
      executionMode: p.executionMode,
      orderCreated: true,
      order: record,
      isTestnet: p.isTestnet,
    };
  }

  /**
   * Записать состояние позиции по символу. tracked <= 0 означает «позиции
   * больше нет» — строка удаляется: ноль строк и есть отсутствие позиции,
   * отдельного флага нет.
   */
  private async persistState(
    symbol: string,
    s: {
      tracked: number;
      avgEntry: number;
      /**
       * P0: цена исполнения входа для геометрии выхода. undefined — не трогаем
       * колонку (legacy-вызовы, которым нечего сказать про fill-цену); число —
       * выставляем (открытие/сопровождение/закрытие позиции).
       */
      avgFillPrice?: number;
      peakMark: number;
      trailStop: number;
      tpPrice: number;
      slPrice: number;
      tp1Price: number;
      tp2Price: number;
      tp1Done: boolean;
      initialStopDist: number;
      recordSellCooldown: boolean;
      /** undefined — не трогаем поле; Date/null — выставляем (открытие/закрытие позиции). */
      positionOpenedAt?: Date | null;
      /**
       * P1 (SELL_FIX_PLAN §3.1): «максимум одно продление» time-stop по ИИ —
       * false при открытии/закрытии позиции, иначе переносится как есть, true —
       * когда гейт только что выдал продление.
       */
      timeStopExtensionUsed: boolean;
      /** §5.4.5: снимок anti-martingale риска; задаётся только при открытии. */
      riskPercentAtOpen?: number | null;
    },
  ) {
    if (s.recordSellCooldown) await this.recordSellAt(symbol);

    if (s.tracked <= 0) {
      await this.positions.remove(symbol);
      return;
    }

    await this.positions.save(symbol, {
      qtyBase: s.tracked,
      avgEntryUsdt: s.avgEntry,
      avgFillPriceUsdt: s.avgFillPrice,
      peakMarkUsdt: s.peakMark,
      trailingStopUsdt: s.trailStop,
      tpPriceUsdt: s.tpPrice,
      slPriceUsdt: s.slPrice,
      tp1PriceUsdt: s.tp1Price,
      tp2PriceUsdt: s.tp2Price,
      tp1Done: s.tp1Done,
      initialStopDistUsdt: s.initialStopDist,
      timeStopExtensionUsed: s.timeStopExtensionUsed,
      openedAt: s.positionOpenedAt,
      riskPercentAtOpen: s.riskPercentAtOpen,
    });
  }

  /**
   * §5.4.6: кулдаун «не входить сразу после продажи» — по символу, а не
   * глобально: иначе продажа по одной монете заблокировала бы вход по другой.
   */
  private async recordSellAt(symbol: string) {
    const st = await this.loadState();
    const map = this.readSymbolLastSellAt(st);
    const now = Date.now();
    // Чистим протухшие записи, иначе карта растёт на одну запись за каждую
    // когда-либо торгованную монету.
    const cooldownMs =
      this.config.get<number>('mexc.buyCooldownAfterSellMs') ?? 600_000;
    for (const [sym, at] of Object.entries(map)) {
      if (now - at > cooldownMs) delete map[sym];
    }
    map[symbol] = now;
    await this.drizzle.db
      .update(botState)
      .set({ symbolLastSellAt: map, updatedAt: new Date() })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  private readSymbolLastSellAt(st: BotStateRow | null): Record<string, number> {
    const raw = st?.symbolLastSellAt;
    if (raw == null || typeof raw !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = typeof v === 'number' ? v : Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
    return out;
  }

  private lastSellAtFor(st: BotStateRow | null, symbol: string): Date | null {
    const at = this.readSymbolLastSellAt(st)[symbol];
    return at ? new Date(at) : null;
  }

  private async loadState(): Promise<BotStateRow | null> {
    return this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
  }

  private hashKey(symbol: string, mark: number): string {
    const minuteBucket = Math.floor(Date.now() / 60_000);
    return createHash('sha256')
      .update(`${symbol}-${minuteBucket}-${mark.toFixed(4)}`)
      .digest('hex')
      .slice(0, 32);
  }

  async getSpotExecutedAgg(): Promise<{
    buyCount: number;
    sellCount: number;
    buyUsdt: number;
    sellUsdt: number;
    profitFromSellsUsdt: number;
  }> {
    const rows = await this.drizzle.db
      .select({ payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          eq(orderIntent.provider, 'binance_spot'),
          eq(orderIntent.status, 'EXECUTED'),
        ),
      );
    let buyCount = 0;
    let sellCount = 0;
    let buyUsdt = 0;
    let sellUsdt = 0;
    let profitFromSellsUsdt = 0;
    for (const r of rows) {
      const p = r.payload as SpotLivePayload | null;
      if (!p?.spot?.side || !p.exchangeResponse) continue;
      const { quoteQty } = parseSpotExchangeFill(p.exchangeResponse);
      if (!Number.isFinite(quoteQty)) continue;
      if (p.spot.side === 'BUY') {
        buyCount++;
        buyUsdt += quoteQty;
      } else if (p.spot.side === 'SELL') {
        sellCount++;
        sellUsdt += quoteQty;
        const rp = p.roundtrip?.realizedPnlUsdtEstimate;
        if (rp != null && Number.isFinite(rp)) profitFromSellsUsdt += rp;
      }
    }
    return { buyCount, sellCount, buyUsdt, sellUsdt, profitFromSellsUsdt };
  }

  /**
   * Компактный отчёт /stats: баланс, прибыль, рынок, позиция, статистика.
   * Все суммы идут с процентом изменения.
   */
  async buildTelegramTradingReport(): Promise<string> {
    const defaultSymbol =
      this.config.get<string>('mexc.spotSymbol') ?? 'SOLUSDT';
    const spotBaseUrl =
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com';
    const isTestnet = spotBaseUrl.includes('testnet');
    const hasKeys = this.binanceSpot.spotExecutionAllowed();

    const bal = hasKeys ? await this.binanceSpot.getAccountBalances() : null;
    const st = await this.loadState();
    const open = await this.positions.listAll();
    // Пара для строк баланса и рынка: первая открытая позиция, иначе последняя
    // выбранная, иначе дефолт. Блок позиций ниже печатает ВСЕ открытые.
    const symbol = open[0]?.symbol ?? st?.activeSymbol ?? defaultSymbol;

    const pairFil = await this.binanceSpot.getLotSizeFilter(symbol);
    const baseAsset = pairFil.ok
      ? pairFil.baseAsset
      : symbol.replace(/USDT$|BUSD$|FDUSD$/, '') || 'SOL';
    const quoteAsset = pairFil.ok ? pairFil.quoteAsset : 'USDT';

    const tick24: SpotTicker24hrResult =
      await this.binanceSpot.getTicker24hr(symbol);
    const mark = tick24.ok ? tick24.lastPrice : NaN;

    // Марк по каждой открытой позиции: у первой он уже есть из tick24 выше —
    // повторный запрос по той же паре не делаем.
    const views = await Promise.all(
      open.map(async (pos) => {
        if (pos.symbol === symbol) return { pos, mark };
        const t = await this.binanceSpot.getTickerPrice(pos.symbol);
        return { pos, mark: t.ok ? t.price : NaN };
      }),
    );

    const spotAsc = await this.loadSpotExecutedAsc();
    const detail = this.computeSpotTradeAnalytics(spotAsc);
    const agg = detail.agg;
    // Бумажный P&L открытых позиций — за вычетом комиссии рыночного выхода:
    // столько реально прибавится к банку, если закрыть их прямо сейчас. Валовую
    // переоценку (mark − avg) как «прибыль» в headline не показываем — на
    // продаже она усыхает на taker-fee/спреде (ADA: +0,15 бумаги → +0,03 факт).
    const takerFeeFrac =
      (this.config.get<number>('strategy.spotTakerFeePercent') ?? 0) / 100;
    const unrealNetRt = views.reduce((sum, v) => {
      const ok =
        v.pos.qtyBase > 0 && v.pos.avgEntryUsdt > 0 && Number.isFinite(v.mark);
      if (!ok) return sum;
      const gross = v.pos.qtyBase * (v.mark - v.pos.avgEntryUsdt);
      const exitFee = v.pos.qtyBase * v.mark * takerFeeFrac;
      return sum + gross - exitFee;
    }, 0);
    // Банк — точка отсчёта статистики: реальный результат = реализованный P&L
    // (продажи − комиссии), иначе пополнение счёта выглядит как заработок.
    const capital = await this.capital.getSnapshot();
    const equityBaseline =
      capital.summary.netContributedUsdt > 0
        ? capital.summary.netContributedUsdt
        : (this.config.get<number | null>('stats.equityBaselineQuote') ?? null);
    // «Всего» — только зафиксированные деньги (та же методика, что День/Неделя),
    // без нереализованной переоценки открытых позиций.
    const realizedTotal = capital.realizedPnlUsdt;

    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const profitDay = this.profitForPeriod(spotAsc, dayAgo);
    const profitWeek = this.profitForPeriod(spotAsc, weekAgo);
    const profitMonth = this.profitForPeriod(spotAsc, monthAgo);

    const out: string[] = [];
    if (isTestnet) out.push('⚠️ TESTNET');

    if (!hasKeys) {
      out.push('💲 Баланс: нет ключей API');
    } else if (bal && !bal.ok) {
      out.push(`💲 Баланс: ${bal.error}`);
    } else if (bal?.ok) {
      const qRow = bal.balances.find((b) => b.asset === quoteAsset);
      const bRow = bal.balances.find((b) => b.asset === baseAsset);
      const qTot =
        (qRow ? parseFloat(qRow.free) : 0) +
        (qRow ? parseFloat(qRow.locked) : 0);
      const bTot =
        (bRow ? parseFloat(bRow.free) : 0) +
        (bRow ? parseFloat(bRow.locked) : 0);
      const baseVal = Number.isFinite(mark) ? bTot * mark : 0;
      // Эквити по ВСЕМУ счёту, а не только по активной паре: остатки других монет
      // тоже часть банка.
      const equity = capital.equityUsdt ?? qTot + baseVal;
      out.push(
        `💲 ${quoteAsset}: ${fmtMoney(qTot)} · ${baseAsset}: ${fmtQty(bTot)} (~${fmtMoney(baseVal)}$)`,
      );
      out.push(`💼 Портфель: ${fmtMoney(equity)}$`);
    }

    out.push('');
    if (capital.summary.netContributedUsdt > 0) {
      out.push(
        `🏦 Банк (вложено): ${fmtMoney(capital.summary.netContributedUsdt)}$`,
      );
    }
    out.push(`💰 Всего (реализ.): ${fmtPnl(realizedTotal, equityBaseline)}`);
    if (Number.isFinite(unrealNetRt) && Math.abs(unrealNetRt) >= 0.005) {
      out.push(
        `📎 В позициях: ${fmtPnl(unrealNetRt, equityBaseline)} — бумажный, за вычетом комиссии`,
      );
    }
    out.push(
      `📅 День: ${fmtPnl(profitDay, equityBaseline)} · Неделя: ${fmtPnl(profitWeek, equityBaseline)} · 30д: ${fmtPnl(profitMonth, equityBaseline)}`,
    );

    out.push('');
    if (tick24.ok) {
      const ch = tick24.priceChangePercent;
      const sign = ch >= 0 ? '+' : '';
      out.push(
        `📈 ${baseAsset}/${quoteAsset}: ${fmtMoney(tick24.lastPrice)} (${sign}${ch.toFixed(2)}% 24ч)`,
      );
    } else {
      out.push(`📈 Рынок: ${tick24.error}`);
    }

    out.push('');
    if (views.length === 0) {
      out.push('📍 Нет позиции');
    } else {
      for (const { pos, mark: m } of views) {
        const asset =
          pos.symbol === symbol ? baseAsset : baseAssetOfSymbol(pos.symbol);
        const avg = pos.avgEntryUsdt;
        const unreal = Number.isFinite(m) ? pos.qtyBase * (m - avg) : NaN;
        const unrealPct =
          Number.isFinite(m) && avg > 0 ? ((m - avg) / avg) * 100 : NaN;
        // Символ в заголовке — только когда позиций несколько: при одной он уже
        // назван строкой рынка выше, и дублировать его незачем.
        const head = views.length > 1 ? `🎯 ${pos.symbol}: ` : '🎯 Позиция: ';
        out.push(
          `${head}${fmtQty(pos.qtyBase)} ${asset} @ ${fmtMoney(avg)} · ${fmtSignedPct(unreal, unrealPct)}${ageSuffix(pos.openedAt)}`,
        );
        if (pos.tp1PriceUsdt > 0) {
          out.push(
            `🟢 TP1: ${fmtMoney(pos.tp1PriceUsdt)}${pos.tp1Done ? ' ✅' : ''}`,
          );
        }
        if (pos.tp2PriceUsdt > 0) {
          out.push(`🟢 TP2: ${fmtMoney(pos.tp2PriceUsdt)}`);
        } else if (pos.tpPriceUsdt > 0 && pos.tp1PriceUsdt === 0) {
          out.push(`🟢 TP: ${fmtMoney(pos.tpPriceUsdt)}`);
        }
        if (pos.slPriceUsdt > 0) {
          out.push(
            `🔴 SL: ${fmtMoney(pos.slPriceUsdt)}${pos.tp1Done ? ' (БУ)' : ''}`,
          );
        }
        if (pos.trailingStopUsdt > 0) {
          out.push(`📉 Трейл: ${fmtMoney(pos.trailingStopUsdt)}`);
        }
      }
      // §5.5: экспозиция — сколько денег реально в рынке. Процент считаем от
      // эквити (то же, чем оперирует гейт portfolio_exposure), а не от суммы позиций.
      const exposure = views.reduce(
        (s, v) => s + (Number.isFinite(v.mark) ? v.pos.qtyBase * v.mark : 0),
        0,
      );
      const eq = capital.equityUsdt;
      const pctOfEquity =
        eq != null && eq > 0
          ? ` (${((exposure / eq) * 100).toFixed(0)}% банка)`
          : '';
      out.push(
        `📦 В рынке: ${fmtMoney(exposure)}$${pctOfEquity} · слотов ${views.length}/${this.maxConcurrentPositions()}`,
      );
    }

    const denom = detail.winningSells + detail.losingSells;
    const wr = denom > 0 ? (detail.winningSells / denom) * 100 : 0;
    out.push('');
    out.push(
      `📊 Сделок: ${agg.buyCount + agg.sellCount} · WR: ${wr.toFixed(0)}% (${detail.winningSells}/${detail.losingSells})`,
    );
    const streak =
      detail.streakCount > 0
        ? detail.streakKind === 'win'
          ? `${detail.streakCount}🟢`
          : `${detail.streakCount}🔴`
        : '—';
    out.push(
      `📈 Серия: ${streak} · Uptime: ${fmtUptimeProcess(process.uptime())}`,
    );

    out.push('');
    for (const line of await this.buildAiStatusLines()) out.push(line);

    return out.join('\n');
  }

  /**
   * Пункт «ИИ» в /stats. Три независимых сигнала, чтобы понять, идёт ли торговля
   * через ИИ прямо сейчас: (1) ключ и флаг заданы; (2) API реально отвечает
   * (пинг /models, кэш 60с); (3) сколько решений модель приняла за 24 часа по
   * журналу — именно это отличает «настроен» от «работает».
   */
  private async buildAiStatusLines(): Promise<string[]> {
    const status = await this.ai.getRuntimeStatus();
    if (!status.configured) {
      return [
        '🤖 ИИ: ⛔ выключен — входы фильтрует только техника',
        '   Задайте DEEPSEEK_API_KEY и DEEPSEEK_ENABLED=true',
      ];
    }

    const head =
      status.blockedUntil != null
        ? `⏸ пауза (лимит запросов) ещё ${fmtDurationShort(status.blockedUntil.getTime() - Date.now())}`
        : status.reachable === false
          ? `⚠️ не отвечает (${status.lastError?.reason ?? 'нет связи'})`
          : '✅ активен';
    const search = status.webSearchDisabledAtRuntime
      ? 'веб-поиск ✗ (отключён API в рантайме)'
      : status.webSearch
        ? 'веб-поиск ✓'
        : 'веб-поиск ✗';
    const guard = status.required ? 'без ИИ входы запрещены' : 'fail-open';
    const ping = status.pingMs != null ? ` · ${status.pingMs} мс` : '';

    const lines = [`🤖 ИИ: ${head} · ${status.model} (${search})${ping}`];

    const balance = await this.ai.getBalance();
    if (balance && balance.ok) {
      // Процент израсходованного депозита ИИ вместо «токенов с запуска»:
      // 100% = депозит кончился, автоторговля останавливается.
      const filled = Math.max(
        0,
        Math.min(10, Math.round(balance.usedPercent / 10)),
      );
      const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
      const suffix = balance.exhausted
        ? ' ⛔ исчерпан — входы остановлены'
        : '';
      lines.push(`   Режим: ${guard}`);
      lines.push(
        `   💳 Депозит ИИ: [${bar}] ${balance.usedPercent.toFixed(0)}% · осталось ${balance.totalBalance.toFixed(2)} ${balance.currency}${suffix}`,
      );
    } else {
      // Баланс недоступен (проверка выключена/нет связи) — прежний индикатор токенов.
      const tokens =
        status.tokensUsedSinceStart > 0
          ? ` · ${status.tokensUsedSinceStart.toLocaleString('en-US')} токенов с запуска`
          : '';
      lines.push(`   Режим: ${guard}${tokens}`);
    }

    return lines;
  }

  async buildTelegramTradingHistoryReport(): Promise<string> {
    const symbol = this.config.get<string>('mexc.spotSymbol') ?? 'SOLUSDT';
    const pairFil = await this.binanceSpot.getLotSizeFilter(symbol);
    const baseAsset = pairFil.ok
      ? pairFil.baseAsset
      : symbol.replace(/USDT$|BUSD$|FDUSD$/, '') || 'SOL';

    const spotAsc = await this.loadSpotExecutedAsc();
    const recent = await this.drizzle.db
      .select()
      .from(orderIntent)
      .orderBy(desc(orderIntent.createdAt))
      .limit(20);

    const out: string[] = ['📜 Последние сделки', ''];
    if (recent.length === 0) {
      out.push('—');
      return out.join('\n');
    }
    const rows = this.ordersToHistoryRows(recent, spotAsc, baseAsset);
    const lines = buildTelegramStatsHistoryBlocks(rows);
    for (const line of lines) out.push(line);
    return out.join('\n');
  }

  private async loadSpotExecutedAsc(): Promise<
    Array<{ id: string; createdAt: Date; payload: unknown }>
  > {
    return this.drizzle.db
      .select({
        id: orderIntent.id,
        createdAt: orderIntent.createdAt,
        payload: orderIntent.payload,
      })
      .from(orderIntent)
      .where(
        and(
          eq(orderIntent.provider, 'binance_spot'),
          eq(orderIntent.status, 'EXECUTED'),
        ),
      )
      .orderBy(asc(orderIntent.createdAt));
  }

  private profitForPeriod(
    rows: Array<{ createdAt: Date; payload: unknown }>,
    since: Date,
  ): number {
    let sum = 0;
    for (const r of rows) {
      if (r.createdAt < since) continue;
      const p = r.payload as SpotLivePayload | null;
      if (p?.spot?.side !== 'SELL') continue;
      const est = p.roundtrip?.realizedPnlUsdtEstimate;
      if (est != null && typeof est === 'number' && Number.isFinite(est)) {
        sum += est;
      }
    }
    return sum;
  }

  private computeSpotTradeAnalytics(
    rows: Array<{ id: string; createdAt: Date; payload: unknown }>,
  ): {
    agg: {
      buyCount: number;
      sellCount: number;
      profitFromSellsUsdt: number;
    };
    winningSells: number;
    losingSells: number;
    streakCount: number;
    streakKind: 'win' | 'loss' | null;
  } {
    let buyCount = 0;
    let sellCount = 0;
    let profitFromSellsUsdt = 0;
    let winningSells = 0;
    let losingSells = 0;
    const seq: (number | null)[] = [];
    for (const r of rows) {
      const p = r.payload as SpotLivePayload | null;
      if (!p?.spot?.side || !p.exchangeResponse) continue;
      if (p.spot.side === 'BUY') {
        buyCount++;
      } else if (p.spot.side === 'SELL') {
        sellCount++;
        const rp = p.roundtrip?.realizedPnlUsdtEstimate;
        if (rp != null && Number.isFinite(rp)) {
          profitFromSellsUsdt += rp;
          seq.push(rp);
          if (rp > 0) winningSells++;
          else if (rp < 0) losingSells++;
        } else {
          seq.push(null);
        }
      }
    }
    let streakCount = 0;
    let streakKind: 'win' | 'loss' | null = null;
    for (let i = seq.length - 1; i >= 0; i--) {
      const v = seq[i];
      if (v == null || v === 0) break;
      const w = v > 0;
      if (streakKind == null) {
        streakKind = w ? 'win' : 'loss';
        streakCount = 1;
      } else if ((streakKind === 'win') === w) {
        streakCount++;
      } else break;
    }
    return {
      agg: { buyCount, sellCount, profitFromSellsUsdt },
      winningSells,
      losingSells,
      streakCount,
      streakKind,
    };
  }

  private ordersToHistoryRows(
    recent: Array<{
      id: string;
      createdAt: Date;
      provider: string;
      side: string;
      status: string;
      payload: unknown;
    }>,
    spotAsc: Array<{ id: string; createdAt: Date; payload: unknown }>,
    baseAsset: string,
  ): TelegramStatsHistoryRow[] {
    const idxMap = new Map(spotAsc.map((r, i) => [r.id, i]));
    const rows: TelegramStatsHistoryRow[] = [];
    for (const r of recent) {
      if (r.provider === 'binance_spot' && r.status === 'EXECUTED') {
        const p = r.payload as SpotLivePayload | null;
        const ex = p?.exchangeResponse;
        const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
        const qa = p?.spot?.quoteAsset ?? 'USDT';
        const sd = p?.spot?.side;
        if (
          sd === 'BUY' &&
          Number.isFinite(quoteQty) &&
          Number.isFinite(baseQty) &&
          baseQty > 0
        ) {
          rows.push({
            kind: 'spot_buy',
            at: r.createdAt,
            baseQty,
            quoteQty,
            avgPrice: quoteQty / baseQty,
            baseAsset,
            quoteAsset: qa,
          });
          continue;
        }
        if (
          sd === 'SELL' &&
          Number.isFinite(quoteQty) &&
          Number.isFinite(baseQty) &&
          baseQty > 0
        ) {
          const idx = idxMap.get(r.id);
          const holdMs = idx != null ? this.sellHoldMs(spotAsc, idx) : null;
          rows.push({
            kind: 'spot_sell',
            at: r.createdAt,
            baseQty,
            quoteQty,
            avgPrice: quoteQty / baseQty,
            baseAsset,
            quoteAsset: qa,
            exitKind: p?.roundtrip?.exitKind ?? null,
            realizedPnlUsdt: p?.roundtrip?.realizedPnlUsdtEstimate ?? null,
            holdMs,
          });
          continue;
        }
      }
      const p = r.payload as SpotLivePayload | null;
      const t = r.createdAt.toISOString().slice(0, 16).replace('T', ' ');
      const err = p?.error ? ` · ${p.error}` : '';
      rows.push({
        kind: 'other',
        line: `• ${t} · ${r.provider}/${r.status}${err}`,
      });
    }
    return rows;
  }

  /**
   * P2-1: последние ПОЛНОСТЬЮ закрытые сделки для контекста ИИ. pnlPct считается
   * из realizedPnlUsdtEstimate и объёма, holdMinutes — по предшествующему BUY.
   * lossStreak — ведущая серия убыточных закрытий (в окне limit). Данные уже в
   * БД: один SELECT, история в ключ кэша решений НЕ входит.
   */
  private async getRecentClosedTradesForAi(
    limit: number,
    symbol?: string,
  ): Promise<{
    trades: Array<{
      symbol: string;
      exitKind: string;
      pnlPct: number;
      holdMinutes: number;
    }>;
    lossStreak: number;
    lastSymbolTrade: {
      exitKind: string;
      pnlPct: number;
      holdMinutes: number;
      minutesAgo: number;
    } | null;
  }> {
    const asc = await this.loadSpotExecutedAsc();
    const closes: Array<{
      symbol: string;
      exitKind: string;
      pnlPct: number;
      holdMinutes: number;
      realizedPnl: number;
      closedAt: Date;
    }> = [];
    // Найденное closedAt берётся из массива, уже загруженного целиком выше —
    // досканирование до конца ради конкретного символа не стоит лишнего запроса.
    let lastSymbolClose: (typeof closes)[number] | null = null;
    for (let i = asc.length - 1; i >= 0; i--) {
      const p = asc[i].payload as SpotLivePayload | null;
      if (p?.spot?.side !== 'SELL' || !p.exchangeResponse) continue;
      const rt = p.roundtrip;
      const after = rt?.trackedBtcAfter;
      // Только полные закрытия (legacy без поля — считаем полным закрытием).
      if (after != null && after > 1e-12) continue;
      const realized = rt?.realizedPnlUsdtEstimate;
      if (realized == null || !Number.isFinite(realized)) continue;
      const { quoteQty } = parseSpotExchangeFill(p.exchangeResponse);
      const costBasis = Number.isFinite(quoteQty) ? quoteQty - realized : 0;
      const pnlPct = costBasis > 0 ? (realized / costBasis) * 100 : 0;
      const holdMs = this.sellHoldMs(asc, i);
      const entry = {
        symbol: p.spot.symbol ?? '?',
        exitKind: rt?.exitKind ?? 'unknown',
        pnlPct,
        holdMinutes: holdMs != null ? holdMs / 60_000 : 0,
        realizedPnl: realized,
        closedAt: asc[i].createdAt,
      };
      if (closes.length < limit) closes.push(entry);
      if (
        symbol != null &&
        lastSymbolClose == null &&
        entry.symbol === symbol
      ) {
        lastSymbolClose = entry;
      }
      if (
        closes.length >= limit &&
        (symbol == null || lastSymbolClose != null)
      ) {
        break;
      }
    }
    let lossStreak = 0;
    for (const c of closes) {
      if (c.realizedPnl < 0) lossStreak++;
      else break;
    }
    return {
      trades: closes.map((c) => ({
        symbol: c.symbol,
        exitKind: c.exitKind,
        pnlPct: c.pnlPct,
        holdMinutes: c.holdMinutes,
      })),
      lossStreak,
      lastSymbolTrade: lastSymbolClose
        ? {
            exitKind: lastSymbolClose.exitKind,
            pnlPct: lastSymbolClose.pnlPct,
            holdMinutes: lastSymbolClose.holdMinutes,
            minutesAgo:
              (Date.now() - lastSymbolClose.closedAt.getTime()) / 60_000,
          }
        : null,
    };
  }

  private sellHoldMs(
    asc: Array<{ createdAt: Date; payload: unknown }>,
    sellIdx: number,
  ): number | null {
    for (let i = sellIdx - 1; i >= 0; i--) {
      const p = asc[i].payload as SpotLivePayload | null;
      if (p?.spot?.side !== 'BUY' || !p.exchangeResponse) continue;
      const { baseQty } = parseSpotExchangeFill(p.exchangeResponse);
      if (!Number.isFinite(baseQty) || baseQty <= 0) continue;
      return asc[sellIdx].createdAt.getTime() - asc[i].createdAt.getTime();
    }
    return null;
  }
}

/** Строковое поле из ответа биржи без «[object Object]» при неожиданном типе. */
function strField(data: Record<string, unknown>, key: string): string {
  const v = data[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function parseFill(data: Record<string, unknown>): {
  executedQty: number;
  cumQuote: number;
} {
  const { baseQty, quoteQty } = parseSpotExchangeFill(data);
  return { executedQty: baseQty, cumQuote: quoteQty };
}

/**
 * Базовый актив из имени пары без похода в API — для позиций, по которым
 * lot-фильтр в этом отчёте не запрашивался. Совпадает с fallback'ом, который
 * отчёт уже применяет к основной паре.
 */
function baseAssetOfSymbol(symbol: string): string {
  return symbol.replace(/USDT$|BUSD$|FDUSD$/, '') || symbol;
}

/** Возраст позиции для /stats — по нему видно, кто подбирается к time-stop. */
function ageSuffix(openedAt: Date | null): string {
  if (!openedAt) return '';
  const h = (Date.now() - openedAt.getTime()) / 3_600_000;
  if (!Number.isFinite(h) || h < 0) return '';
  return h < 1 ? ` · ${Math.round(h * 60)}м` : ` · ${h.toFixed(1)}ч`;
}

function fmtMoney(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
}

function fmtQty(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}

function fmtPnl(v: number, baseline: number | null): string {
  const sign = v >= 0 ? '+' : '';
  const abs = `${sign}${fmtStatsNumber(v, 2, 2)}$`;
  if (baseline && baseline > 0 && Number.isFinite(v)) {
    const pct = (v / baseline) * 100;
    return `${abs} (${sign}${pct.toFixed(2)}%)`;
  }
  return abs;
}

function fmtSignedPct(abs: number, pct: number): string {
  const sign = abs >= 0 ? '+' : '';
  const absStr = Number.isFinite(abs)
    ? `${sign}${fmtStatsNumber(abs, 2, 2)}$`
    : '—';
  if (!Number.isFinite(pct)) return absStr;
  return `${absStr} (${sign}${pct.toFixed(2)}%)`;
}

// Экспорт утилит формата для других модулей
export { fmtMoney, fmtQty, fmtSignedPct };
export type { TelegramStatsHistoryRow };
