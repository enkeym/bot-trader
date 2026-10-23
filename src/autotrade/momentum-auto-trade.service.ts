import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import axios from 'axios';
import { desc, eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  botState,
  futuresPosition,
  strategyEquityDaily,
} from '../drizzle/schema';
import {
  RebalanceService,
  asFlagVector,
  lastCompletedUtcDay,
  type ResizeSkipReason,
} from '../order/rebalance.service';
import { mainKeyboardLayout } from '../telegram/telegram-buttons.const';

const BOT_STATE_ID = 'default';
/** Kill-switch по просадке эквити — снимается только вручную. */
const BLOCK_REASON_DRAWDOWN = 'equity_drawdown';

/**
 * Состояние для UI: три значения вместо четырёх спотовых — у портфельной
 * стратегии нет «авто-паузы по серии убытков» (её роль играет crash-фильтр,
 * а это часть самой стратегии, а не режим бота).
 */
export interface MomentumRuntimeStatus {
  state: 'ON' | 'OFF' | 'BLOCKED';
  blockReason: string | null;
  /** Фильтр в рынке (true) или в кэше (false). */
  inMarket: boolean;
  openPositions: number;
}

/** Почему пересайз под новый банк не состоялся — текст для пользователя в bank-dialog.format. */
export type CapitalChangeSkipReason =
  | 'autotrade_off'
  | 'blocked'
  | 'tick_running'
  | 'rebalance_due'
  | 'failed'
  | ResizeSkipReason;

export interface CapitalChangeOutcome {
  applied: boolean;
  reason?: CapitalChangeSkipReason;
  orders: number;
  grossUsdt: number;
}

export interface MomentumStatus {
  autoTradeEnabled: boolean;
  blockedReason: string | null;
  /** Сводка: в рынке хотя бы один транш (HR-M12 п.4). */
  inMarket: boolean;
  /** Сколько траншей сейчас в рынке по своим кривым — из `MOM_TRANCHES`. */
  lanesInMarket: number;
  tranches: number;
  /** Последняя точка дневной кривой — до сегодняшних движений денег. */
  equityUsdt: number | null;
  equityMa: number | null;
  /** Пик TWR-индекса, пересчитанный в USDT при текущем капитале (HR-M7). */
  peakEquityUsdt: number | null;
  /** Просадка TWR-индекса от пика — та же, что видит circuit breaker. */
  drawdownPercent: number | null;
  openPositions: number;
  nextRebalanceAt: Date | null;
  lastTickAt: Date | null;
}

/**
 * Планировщик momentum-стратегии. Заменяет тик-цикл спот-бота: у портфельной
 * стратегии нет «поиска входа» каждые три минуты — есть ежедневный тик
 * сопровождения и ребаланс раз в `MOM_REBALANCE_DAYS`.
 *
 * Разделение обязанностей (HR-4 — ключевое):
 * - **ежедневный тик** (эквити, crash-фильтр, circuit breaker) работает ВСЕГДА,
 *   пока есть открытые позиции — даже при выключенной автоторговле и при
 *   сработавшем kill-switch. Предохранитель, который умеет только «не входить»,
 *   бесполезен: закрывать позиции должен именно он.
 * - **ребаланс** (новые входы) идёт только при включённой автоторговле и снятом
 *   kill-switch.
 */
@Injectable()
export class MomentumAutoTradeService implements OnModuleInit {
  private readonly log = new Logger(MomentumAutoTradeService.name);
  /** Heartbeat: когда последний раз ЗАВЕРШИЛСЯ дневной тик. */
  private lastTickAt: number | null = null;
  private tickRunning = false;

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly audit: AuditService,
    private readonly rebalance: RebalanceService,
  ) {}

  /**
   * Гарантирует существование единственной строки `BotState`. Критично: все
   * остальные места работают через `UPDATE ... WHERE id='default'`, а такой
   * UPDATE по отсутствующей строке НЕ падает — он молча обновляет 0 записей.
   * Без этого upsert после `make clean-data` (TRUNCATE сносит строку) бот
   * выглядит работающим, но `autoTradeEnabled` никогда не становится true,
   * а дневной тик каждый раз выходит на «автоторговля выключена» (баг 2026-07-25:
   * паттерн был в удалённом спотовом `AutoTradeService.onModuleInit` и потерялся
   * при миграции).
   */
  async onModuleInit(): Promise<void> {
    await this.drizzle.db
      .insert(botState)
      .values({
        id: BOT_STATE_ID,
        autoTradeEnabled: false,
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
  }

  /**
   * 00:05 UTC — сразу после закрытия дневного бара: эквити за завершившийся
   * день уже финальна, а сигнал считается по закрытым барам (без lookahead).
   */
  @Cron('5 0 * * *', { name: 'momentum-daily-tick', timeZone: 'UTC' })
  async dailyTick(): Promise<void> {
    if (this.tickRunning) {
      this.log.warn('Предыдущий дневной тик ещё не завершён — пропуск');
      return;
    }
    this.tickRunning = true;
    try {
      await this.runDailyTick();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error(`Дневной тик упал: ${msg}`);
      await this.audit.log('error', 'momentum_tick_failed', { error: msg });
    } finally {
      this.tickRunning = false;
      this.lastTickAt = Date.now();
    }
  }

  /**
   * Повтор дневного тика, если плановый не записал точку за вчера (rate-limit
   * или сеть в 00:05 — 15.10.2026 так пропали и точка кривой, и ребаланс).
   * Без повтора день добирался только следующим плановым тиком: ребаланс
   * сдвигался на сутки, и корзина транша собиралась по чужому дню, расходясь
   * с оракулом составом. Повтор в тот же день оставляет дату корзины прежней.
   * Минуты 20 и 50 — после планового тика, не вперёд него; окно до 06:00 UTC —
   * чтобы постоянная поломка (нет банка в PAPER, мёртвые ключи) давала не
   * 48 повторов в сутки, а 12, и дальше её ловил watchdog.
   */
  @Cron('20,50 0-5 * * *', {
    name: 'momentum-daily-tick-retry',
    timeZone: 'UTC',
  })
  async retryDailyTick(): Promise<void> {
    if (this.tickRunning) return;
    if (await this.rebalance.hasEquityPointForLastDay()) return;
    // Те же условия, что у самого тика: иначе выключенный бот без позиций
    // повторял бы его каждые полчаса впустую.
    const state = await this.readState();
    if (!state?.autoTradeEnabled && (await this.countOpenPositions()) === 0) {
      return;
    }
    await this.audit.log('warn', 'momentum_tick_retry', {
      date: new Date(lastCompletedUtcDay()).toISOString().slice(0, 10),
    });
    await this.dailyTick();
  }

  /** Ручной запуск того же тика (кнопка в Telegram, отладка). */
  async runDailyTickNow(): Promise<void> {
    await this.dailyTick();
  }

  /**
   * Вкл/выкл автоторговли. Включение вручную — единственный способ снять
   * kill-switch: circuit breaker сам не разблокируется никогда, иначе просадка
   * ниже лимита превратилась бы в цикл «закрыли — открыли снова».
   */
  async setEnabled(enabled: boolean, notifyChatId?: string): Promise<void> {
    // Снимаем именно просадочный kill-switch — сбрасываем якорь пика breaker'а
    // на "сейчас" (см. комментарий у `breakerResetAt` в schema.ts). Иначе
    // TWR-кривая, замороженная на время простоя без позиций, тут же даёт тот
    // же ≥25%-разрыв на следующем тике — разблокировка не срабатывает.
    const current = enabled ? await this.readState() : null;
    const resumingFromDrawdown =
      enabled && current?.blockedReason === BLOCK_REASON_DRAWDOWN;
    await this.drizzle.db
      .update(botState)
      .set({
        autoTradeEnabled: enabled,
        ...(enabled ? { blockedReason: null, blockedAt: null } : {}),
        ...(resumingFromDrawdown ? { breakerResetAt: new Date() } : {}),
        ...(notifyChatId != null ? { notifyChatId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.audit.log('info', enabled ? 'autotrade_on' : 'autotrade_off', {
      source: 'manual',
      ...(resumingFromDrawdown ? { breakerReset: true } : {}),
    });
  }

  /**
   * Запомнить чат для алертов, НЕ трогая состояние торговли. Отдельный метод, а
   * не `setEnabled(currentState, chatId)`: `setEnabled(true)` попутно снимает
   * kill-switch, и «просто запомнить чат» превратилось бы в разблокировку.
   */
  async rememberNotifyChat(chatId: string): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({ notifyChatId: chatId, updatedAt: new Date() })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  /**
   * Пересобрать размер портфеля под только что записанный депозит/вывод
   * (HR-M9 п.6). Гейты те же, что у ребаланса: выключенный или заблокированный
   * бот новых ордеров не шлёт. Если ребаланс и так на ближайшем тике — он
   * учтёт новый банк сам, а два прогона подряд лишь удвоили бы комиссии.
   *
   * На время пересайза поднимаем `tickRunning`: дневной тик и пересайз читают и
   * пишут одни и те же позиции, параллельно им работать нельзя.
   *
   * Ledger уже записан — сбой здесь не должен выглядеть как несостоявшаяся
   * запись банка, поэтому исключение превращается в `failed` и аудит.
   */
  async applyCapitalChange(
    ledgerEntryId: string,
  ): Promise<CapitalChangeOutcome> {
    const none = { applied: false, orders: 0, grossUsdt: 0 };
    // Причина отказа идёт и в аудит: иначе по выгрузке не понять, почему
    // пополнение не пересобрало портфель. Отказы самого `resizeToEquity`
    // он аудитит сам — здесь только гейты.
    const skip = async (
      reason: CapitalChangeSkipReason,
    ): Promise<CapitalChangeOutcome> => {
      await this.audit.log('info', 'resize_skipped', { reason, ledgerEntryId });
      return { ...none, reason };
    };
    if (this.tickRunning) return skip('tick_running');
    const state = await this.readState();
    if (!state?.autoTradeEnabled) return skip('autotrade_off');
    if (state.blockedReason) return skip('blocked');
    if (this.isRebalanceDue(state.nextRebalanceAt))
      return skip('rebalance_due');

    this.tickRunning = true;
    try {
      const outcome = await this.rebalance.resizeToEquity(ledgerEntryId);
      if (!outcome.executed) return { ...none, reason: outcome.reason };
      return {
        applied: true,
        orders: outcome.plans.length,
        grossUsdt: outcome.grossUsdt,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error(`Пересайз портфеля упал: ${msg}`);
      await this.audit.log('error', 'resize_failed', {
        ledgerEntryId,
        error: msg,
      });
      return { ...none, reason: 'failed' };
    } finally {
      this.tickRunning = false;
    }
  }

  async getRuntimeStatus(): Promise<MomentumRuntimeStatus> {
    const [state, openPositions] = await Promise.all([
      this.readState(),
      this.countOpenPositions(),
    ]);
    const blockReason = state?.blockedReason ?? null;
    return {
      state: blockReason ? 'BLOCKED' : state?.autoTradeEnabled ? 'ON' : 'OFF',
      blockReason,
      inMarket: state?.filterInMarket ?? true,
      openPositions,
    };
  }

  /**
   * Минимальный рабочий банк: ниже него портфель ФИЗИЧЕСКИ не строится —
   * каждая нога оказывается ниже минимального нотионала и молча отбрасывается.
   * Формула та же, что в docs/STRATEGY.md §1:
   * `2 × k × минимальная_нога / grossExposure`, где `k = floor(N × quantile)`.
   */
  get minWorkingBankUsdt(): number {
    const universe = this.config.get<string[]>('momentum.universe') ?? [];
    const quantile = this.config.get<number>('momentum.quantile') ?? 0.33;
    const minLeg = this.config.get<number>('momentum.minLegNotionalUsdt') ?? 20;
    const gross = this.config.get<number>('momentum.grossExposure') ?? 1;
    const k = Math.max(1, Math.floor(universe.length * quantile));
    if (gross <= 0) return 0;
    return (2 * k * minLeg) / gross;
  }

  private async runDailyTick(): Promise<void> {
    const state = await this.readState();
    const openPositions = await this.countOpenPositions();

    // Тик сопровождения нужен, пока есть что защищать, ИЛИ пока торговля
    // разрешена (иначе кривая эквити рвётся и фильтру нечего сравнивать).
    if (!state?.autoTradeEnabled && openPositions === 0) {
      this.log.log('Автоторговля выключена и позиций нет — тик пропущен');
      return;
    }

    const equity = await this.rebalance.dailyEquityUpdate();

    await this.checkNewPeakConfirmed(equity.equityUsdt);

    const breaker = await this.checkCircuitBreaker(
      equity.equityUsdt,
      state?.blockedReason ?? null,
      state?.breakerResetAt ?? null,
    );
    if (breaker.tripped) return;

    if (!state?.autoTradeEnabled) {
      this.log.log('Автоторговля выключена — ребаланс не выполняется');
      return;
    }
    if (state.blockedReason) {
      this.log.warn(
        `Kill-switch активен (${state.blockedReason}) — ребаланс не выполняется`,
      );
      return;
    }
    // Флип в кэш уже закрыл позиции внутри dailyEquityUpdate; ребалансить в тот
    // же тик нечего — целевой портфель всё равно пуст.
    if (equity.flippedToCash) return;

    // F2: если на прошлом ребалансе часть ордеров не прошла, портфель стоит
    // ненейтральным до следующего — доводим его каждый день до той же цели.
    if (!this.isRebalanceDue(state.nextRebalanceAt)) {
      const topUp = await this.rebalance.topUpPortfolio();
      if (topUp.length > 0) {
        await this.alert(
          `🧷 Доводка портфеля: добрано ${topUp.length} ног после неудачных ордеров прошлого ребаланса.`,
        );
      }
      return;
    }
    const outcome = await this.rebalance.executeRebalance();
    if (outcome.executed && outcome.plans.length > 0) {
      await this.alert(
        `🔁 Ребаланс: ${outcome.plans.length} ордеров, ` +
          `лонгов ${outcome.targetLongs.length} / шортов ${outcome.targetShorts.length}, ` +
          `гросс ${outcome.grossUsdt.toFixed(2)} USDT`,
      );
    }
  }

  /**
   * Watchdog: раз в час проверяем, что дневной тик вообще происходит. Молчащий
   * планировщик при открытых позициях — это портфель без crash-фильтра и без
   * circuit breaker, то есть ровно та ситуация, от которой они защищают.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'momentum-watchdog' })
  async watchdog(): Promise<void> {
    const openPositions = await this.countOpenPositions();
    if (openPositions === 0) return;
    const last = this.lastTickAt;
    // 26 часов, а не 24: суточный тик плюс запас на рестарт/лаг планировщика.
    const staleMs = 26 * 60 * 60 * 1000;
    if (last != null && Date.now() - last < staleMs) return;
    // После рестарта процесса lastTickAt пуст — сравниваем с последней точкой
    // кривой эквити, она переживает перезапуск.
    if (last == null) {
      const lastRow = await this.drizzle.db
        .select({ createdAt: strategyEquityDaily.createdAt })
        .from(strategyEquityDaily)
        .orderBy(desc(strategyEquityDaily.date))
        .limit(1)
        .then((r) => r[0] ?? null);
      if (lastRow && Date.now() - lastRow.createdAt.getTime() < staleMs) return;
    }
    await this.audit.log('error', 'momentum_watchdog_stale', {
      openPositions,
      lastTickAt: last == null ? null : new Date(last).toISOString(),
    });
    await this.alert(
      `⚠️ Дневной тик не выполнялся более 26 часов, а открыто позиций: ${openPositions}. ` +
        'Портфель сейчас без crash-фильтра и circuit breaker — проверьте бота.',
    );
  }

  /**
   * Circuit breaker по просадке от пика собственной эквити. Отдельный от
   * crash-фильтра предохранитель: фильтр — часть стратегии (её ждём обратно в
   * рынок), breaker — аварийный стоп с ручным снятием.
   */
  private async checkCircuitBreaker(
    equityUsdt: number | null,
    blockedReason: string | null,
    breakerResetAt: Date | null,
  ): Promise<{ tripped: boolean }> {
    const limitPercent =
      this.config.get<number>('momentum.maxEquityDrawdownPercent') ?? 0;
    if (limitPercent <= 0 || equityUsdt == null || equityUsdt <= 0) {
      return { tripped: false };
    }
    if (blockedReason === BLOCK_REASON_DRAWDOWN) return { tripped: false };

    // F4: просадка считается по TWR-индексу, а не по сырой эквити в USDT.
    // По сырой пополнение банка завышало бы пик, а вывод больше лимита сразу
    // выглядел бы как провал и остановил бы бота на ровном месте.
    // `breakerResetAt` учитывает только точки ПОСЛЕ ручного снятия предыдущего
    // трипа — иначе пик остаётся довоенным, и первый же тик после разблокировки
    // ловит тот же самый разрыв повторно (см. `setEnabled`).
    const curve = await this.twrCurve(breakerResetAt);
    if (curve.current == null || curve.peak == null || curve.peak <= 0) {
      return { tripped: false };
    }
    const drawdownPercent = ((curve.peak - curve.current) / curve.peak) * 100;
    if (drawdownPercent < limitPercent) return { tripped: false };

    await this.audit.log('error', 'circuit_breaker', {
      drawdownPercent: Math.round(drawdownPercent * 100) / 100,
      limitPercent,
      peakTwrIndex: curve.peak,
      twrIndex: curve.current,
      equityUsdt,
    });
    // Порядок важен: сначала блокируем новые входы, потом закрываем. Иначе
    // между закрытием и блокировкой мог бы проскочить ребаланс.
    await this.block(BLOCK_REASON_DRAWDOWN);
    await this.rebalance.closeAllPositions(BLOCK_REASON_DRAWDOWN);
    await this.alert(
      `🛑 Circuit breaker: просадка ${drawdownPercent.toFixed(1)}% от пика ` +
        `(лимит ${limitPercent}%). Все позиции закрыты, новые входы заблокированы. ` +
        'Снятие — только вручную.',
    );
    return { tripped: true };
  }

  async getStatus(): Promise<MomentumStatus> {
    const [state, lastEquity, openPositions] = await Promise.all([
      this.readState(),
      this.drizzle.db
        .select()
        .from(strategyEquityDaily)
        .orderBy(desc(strategyEquityDaily.date))
        .limit(1)
        .then((r) => r[0] ?? null),
      this.countOpenPositions(),
    ]);
    const equityUsdt = lastEquity?.equityUsdt ?? null;
    // Просадка и пик — по TWR-индексу, ровно как у circuit breaker'а (HR-M7):
    // по сырой USDT-кривой пополнение банка на следующий день становилось бы
    // новым «пиком», а вывод — «просадкой» и запретом вывода в `/withdraw`.
    // Пик показываем в сегодняшних деньгах: эквити × пик/текущий — сколько
    // было бы на счёте при текущем капитале, стой индекс на максимуме.
    const { peak, current } = await this.twrCurve(
      state?.breakerResetAt ?? null,
    );
    const hasCurve = peak != null && current != null && peak > 0 && current > 0;
    const drawdownPercent = hasCurve ? ((peak - current) / peak) * 100 : null;
    const peakEquityUsdt =
      hasCurve && equityUsdt != null ? (equityUsdt * peak) / current : null;
    const inMarket = state?.filterInMarket ?? true;
    // То же чтение вектора, что у тика: пустой лейн берёт сводку, иначе отчёт до
    // первого тика после апгрейда показал бы «0 из N» при открытом портфеле.
    const tranches = Math.max(
      1,
      this.config.get<number>('momentum.tranches') ?? 1,
    );
    const lanesInMarket = asFlagVector(
      state?.laneFilterInMarket,
      tranches,
      inMarket,
    ).filter(Boolean).length;
    return {
      autoTradeEnabled: state?.autoTradeEnabled ?? false,
      blockedReason: state?.blockedReason ?? null,
      inMarket,
      lanesInMarket,
      tranches,
      equityUsdt,
      equityMa: lastEquity?.equityMa ?? null,
      peakEquityUsdt,
      drawdownPercent,
      openPositions,
      nextRebalanceAt: state?.nextRebalanceAt ?? null,
      lastTickAt: this.lastTickAt == null ? null : new Date(this.lastTickAt),
    };
  }

  // --------------------------------------------------------------------

  /** null (стратегия ещё не ребалансировалась) означает «пора сейчас». */
  private isRebalanceDue(nextRebalanceAt: Date | null): boolean {
    if (nextRebalanceAt == null) return true;
    return nextRebalanceAt.getTime() <= Date.now() + 60_000;
  }

  /**
   * Уведомление о пике эквити ПОДТВЕРЖДЁННОЕ, а не на каждый рост: шлём,
   * когда TWR впервые после нового рекорда ушёл ниже него, а не в день
   * самого рекорда — иначе алерт дублировался бы на каждый мелкий рост.
   * Пик считаем по `twrIndex`, а не по сырой `equityUsdt` (F4/HR-M7):
   * вывод/пополнение банка не должны выглядеть как «упали от пика»
   * (реальный кейс: 1037 → вывод 200 → 837, хотя прибыли бот не терял).
   * `notifiedPeakTwrIndex` в BotState не даёт повторить уведомление про тот
   * же пик на второй и последующие дни просадки.
   */
  private async checkNewPeakConfirmed(
    equityUsdt: number | null,
  ): Promise<void> {
    if (equityUsdt == null || equityUsdt <= 0) return;
    const rows = await this.drizzle.db
      .select({
        equityUsdt: strategyEquityDaily.equityUsdt,
        twrIndex: strategyEquityDaily.twrIndex,
      })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date));
    const points = rows.filter(
      (r): r is { equityUsdt: number; twrIndex: number } =>
        r.twrIndex != null && r.twrIndex > 0,
    );
    if (points.length === 0) return;
    const today = points[0];
    const peakPoint = points.reduce((best, p) =>
      p.twrIndex > best.twrIndex ? p : best,
    );
    if (today.twrIndex >= peakPoint.twrIndex) return;

    const state = await this.readState();
    const notifiedPeak = state?.notifiedPeakTwrIndex ?? null;
    if (notifiedPeak != null && notifiedPeak >= peakPoint.twrIndex) return;

    await this.drizzle.db
      .update(botState)
      .set({ notifiedPeakTwrIndex: peakPoint.twrIndex, updatedAt: new Date() })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.audit.log('info', 'equity_peak_confirmed', {
      peakTwrIndex: peakPoint.twrIndex,
      peakEquityUsdt: Math.round(peakPoint.equityUsdt * 100) / 100,
      equityUsdt: Math.round(today.equityUsdt * 100) / 100,
    });
    await this.alert(
      `📈 Новый пик банка подтверждён: ${peakPoint.equityUsdt.toFixed(2)} USDT ` +
        `(сейчас ${today.equityUsdt.toFixed(2)} USDT). Пик считается без учёта ` +
        'пополнений/выводов.',
    );
  }

  /**
   * Пик и текущее значение TWR-индекса (F4). Нулевые/пустые точки
   * отбрасываются: точки до введения колонки индекса не имеют.
   */
  private async twrCurve(afterDate?: Date | null): Promise<{
    peak: number | null;
    current: number | null;
  }> {
    const rows = await this.drizzle.db
      .select({
        date: strategyEquityDaily.date,
        twrIndex: strategyEquityDaily.twrIndex,
      })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date));
    // После ручного сброса breaker'а (`breakerResetAt`) старые точки для пика
    // не считаем — иначе разблокировка ловит тот же довоенный разрыв заново.
    // `current` тоже берём только из свежих точек: пока их нет, честнее не
    // оценивать просадку вовсе, чем сравнить её с чужим, довоенным пиком.
    const scoped =
      afterDate != null
        ? rows.filter((r) => r.date.getTime() >= afterDate.getTime())
        : rows;
    const values = scoped
      .map((r) => r.twrIndex)
      .filter((x): x is number => x != null && x > 0);
    if (values.length === 0) return { peak: null, current: null };
    return { peak: Math.max(...values), current: values[0] };
  }

  private async countOpenPositions(): Promise<number> {
    const rows = await this.drizzle.db
      .select({ id: futuresPosition.id })
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    return rows.length;
  }

  private async readState() {
    return this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
  }

  private async block(reason: string): Promise<void> {
    await this.drizzle.db
      .update(botState)
      .set({
        blockedReason: reason,
        blockedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  /**
   * Telegram-алерт. Свой минимальный отправитель, а не зависимость от
   * TelegramService: тот импортирует автоторговлю, и обратная связь замкнула бы
   * модули в цикл.
   *
   * К алерту ОБЯЗАТЕЛЬНО прикладывается клавиатура под НОВОЕ состояние: Telegram
   * держит последнюю присланную раскладку, пока не пришлётся новая, а значит
   * после автоматической блокировки пользователь видел бы кнопки работающего бота
   * («Выключить автоторговлю» у заблокированного) — ровно тот же рассинхрон,
   * что и у молчавшей кнопки выключения (инцидент 2026-08-02).
   */
  private async alert(text: string): Promise<void> {
    const token = this.config.get<string>('telegramBotToken');
    if (!token) return;
    const state = await this.readState();
    const chatId =
      state?.notifyChatId ?? this.config.get<string>('telegramAlertChatId');
    if (!chatId) return;
    try {
      await axios.post(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          chat_id: chatId,
          text,
          reply_markup: await this.currentKeyboardMarkup(),
        },
        { timeout: 15_000 },
      );
    } catch (e) {
      this.log.warn(`telegram send: ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * Reply-клавиатура под текущее состояние. Раскладка — из того же единого
   * источника, что и у TelegramService (`mainKeyboardLayout`), иначе меню в
   * уведомлении расходится с меню в ответах на команды. Импорт безопасен:
   * `telegram-buttons.const.ts` — чистые строки без зависимостей, цикла модулей нет.
   */
  private async currentKeyboardMarkup(): Promise<{
    keyboard: Array<Array<{ text: string }>>;
    resize_keyboard: true;
    is_persistent: true;
  }> {
    const status = await this.getRuntimeStatus();
    const layout = mainKeyboardLayout({
      state: status.state,
      resumable: false,
      isAdmin: true,
      // Алерт прилетает из фонового тика, а не в ответ на сообщение — про
      // pending-диалог ввода банка он не знает (это состояние живёт в Redis на
      // стороне TelegramService). Худшее последствие — временно пропавшая кнопка
      // «Отмена ввода банка»; сама отмена остаётся доступной как /cancel.
      awaitingBankInput: false,
    });
    return {
      keyboard: layout.map((row) => row.map((text) => ({ text }))),
      resize_keyboard: true,
      is_persistent: true,
    };
  }
}
