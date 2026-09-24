import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, Context, InlineKeyboard, InputFile, Keyboard } from 'grammy';
import { MomentumAutoTradeService } from '../autotrade/momentum-auto-trade.service';
import { MarketStatsService } from '../market/market-stats.service';
import { randomUUID } from 'crypto';
import { desc, eq } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import { futuresPosition, rebalanceLog, telegramUser } from '../drizzle/schema';
import { MexcFuturesService } from '../mexc/mexc-futures.service';
import type { FuturesTicker } from '../mexc/mexc-futures.service';
import {
  formatHistoryReport,
  formatPortfolioReport,
  formatWithdrawalReport,
  type ReportPosition,
} from './momentum-report.format';
import {
  CapitalService,
  type CapitalSnapshot,
} from '../capital/capital.service';
import {
  CapitalEntryKind,
  parseBankAmount,
} from '../capital/capital-ledger.util';
import {
  autoTradeOffMessage,
  bankCancelMessage,
  bankCommitMessage,
  bankDialogEnablesTrading,
  bankDialogResizesPortfolio,
  bankPromptMessage,
  type BankDialogBotState,
  type BankPromptIntent,
} from './bank-dialog.format';
import { RedisService } from '../redis/redis.service';
import { TradeExportService } from '../order/trade-export.service';
import { DiagnosticsService } from '../diagnostics/diagnostics.service';
import { formatDiagnosticsReport } from '../diagnostics/diagnostics.format';
import { FxService } from '../fx/fx.service';

import {
  BTN_AUTO_OFF,
  BTN_AUTO_ON,
  BTN_AUTO_STOP,
  BTN_AUTO_UNBLOCK,
  BTN_CANCEL_BANK,
  BTN_DEBUG,
  BTN_EXPORT,
  BTN_HISTORY,
  BTN_MARKET,
  BTN_RECONCILE_BANK,
  BTN_STATS,
  BTN_TICK,
  BTN_WITHDRAW,
  mainKeyboardLayout,
} from './telegram-buttons.const';

const MAX_MSG = 4000;

/** Незавершённый диалог ввода банка: сумма получена, ждём подтверждения типа операции. */
interface BankPrompt {
  chatId: string;
  /**
   * Запуск бота или просто пересверка суммы. Несётся через весь диалог: от него
   * зависит, включится ли торговля в конце и что написано при отмене.
   * Необязательное — диалоги, начатые до деплоя, лежат в Redis без этого поля.
   */
  intent?: BankPromptIntent;
  declaredUsdt?: number;
  amountUsdt?: number;
  kind?: CapitalEntryKind;
  exchangeEquityUsdt?: number | null;
}

@Injectable()
export class TelegramService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(TelegramService.name);
  private bot?: Bot;
  private readonly claimedUpdateIdsLocal = new Set<number>();
  /** Fallback для диалога ввода банка, когда Redis недоступен. */
  private readonly bankPromptsLocal = new Map<
    number,
    { value: BankPrompt; expiresAt: number }
  >();

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly autoTrade: MomentumAutoTradeService,
    private readonly redis: RedisService,
    private readonly marketStats: MarketStatsService,
    private readonly tradeExport: TradeExportService,
    private readonly diagnostics: DiagnosticsService,
    private readonly capital: CapitalService,
    private readonly fx: FxService,
    private readonly futures: MexcFuturesService,
  ) {}

  onApplicationBootstrap() {
    this.logger.log('Telegram: onApplicationBootstrap');
    if (process.env.NODE_ENV === 'test') {
      this.logger.warn('Telegram disabled (NODE_ENV=test)');
      return;
    }
    const token =
      this.config.get<string>('telegramBotToken')?.trim() ||
      process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      this.logger.warn('TELEGRAM_BOT_TOKEN пуст — Telegram выключен');
      return;
    }

    const adminIds = this.config.get<string[]>('adminTelegramIds') ?? [];
    if (adminIds.length === 0) {
      this.logger.warn('ADMIN_TELEGRAM_IDS пуст — команды недоступны');
    }
    if (this.bot) {
      this.logger.warn('Telegram: повторный bootstrap — пропуск');
      return;
    }
    this.bot = new Bot(token);

    this.bot.use(async (ctx, next) => {
      const id = ctx.update.update_id;
      const claimed = await this.claimUpdateOnce(id);
      if (!claimed) return;
      await next();
    });

    this.bot.catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Telegram: ${msg}`,
        err instanceof Error ? err.stack : undefined,
      );
    });

    const statsHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const text = await this.buildPortfolioReport();
      await ctx.reply(clip(text), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    const historyHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const text = await this.buildHistoryReport();
      await ctx.reply(clip(text), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    const withdrawHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const text = await this.buildWithdrawalReport();
      // parse_mode: 'HTML' — только для этого отчёта: Telegram не красит текст,
      // жирный шрифт + 🟢 в formatWithdrawalReport требуют HTML-разметки.
      await ctx.reply(clip(text), {
        parse_mode: 'HTML',
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };

    this.bot.command('start', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.upsertUser(ctx);
      await ctx.reply(
        'Трейдер MEXC Futures (cross-sectional momentum) · /stats /history /market /autotrade /tick',
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    });

    this.bot.command('menu', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply('Меню:', {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    });

    this.bot
      .filter(
        (ctx) =>
          ctx.hasCommand('stats') ||
          ctx.hasCommand('статистика') ||
          ctx.hasText(BTN_STATS),
      )
      .use(statsHandler);

    this.bot
      .filter(
        (ctx) =>
          ctx.hasCommand('history') ||
          ctx.hasCommand('история') ||
          ctx.hasText(BTN_HISTORY),
      )
      .use(historyHandler);

    this.bot
      .filter(
        (ctx) =>
          ctx.hasCommand('withdraw') ||
          ctx.hasCommand('вывод') ||
          ctx.hasText(BTN_WITHDRAW),
      )
      .use(withdrawHandler);

    // Пересверка банка без переключения автоторговли (BTN_RECONCILE_BANK) —
    // тот же диалог, что и «Включить автоторговлю», но доступен, пока бот уже
    // работает: иначе крупный вывод посреди работы стратегии некуда
    // задекларировать без остановки бота (setEnabled внутри commitBank всё
    // равно безопасен — если автоторговля уже ON, он просто подтверждает это).
    this.bot
      .filter(
        (ctx) =>
          ctx.hasCommand('bank') ||
          ctx.hasCommand('банк') ||
          ctx.hasText(BTN_RECONCILE_BANK),
      )
      .use(async (ctx) => {
        if (!this.isTelegramAdmin(ctx)) return;
        await this.startBankPrompt(ctx, 'reconcile');
      });

    const exportHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const kb = new InlineKeyboard()
        .text('📅 Сутки', 'export:day')
        .row()
        .text('🗓 Неделя', 'export:week')
        .row()
        .text('🗓 Месяц', 'export:month')
        .row()
        // Форвард-тест длится дольше месяца — для итогового анализа нужна
        // выгрузка без нижней границы, иначе первые недели теста отрежутся.
        .text('🗄 Всё время', 'export:all');
      await ctx.reply('Период выгрузки:', { reply_markup: kb });
    };

    this.bot.filter((ctx) => ctx.hasText(BTN_EXPORT)).use(exportHandler);

    /**
     * Самопроверка: прогон всех правил по текущему состоянию. Только чтение —
     * кнопка безопасна в любом состоянии бота, включая BLOCKED. Кнопка выгрузки
     * показывается только когда есть что выгружать: выгрузка «по проблемам» без
     * проблем — это просто ещё один способ выгрузить всё, а он уже есть.
     */
    const debugHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply('🔍 Проверяю бота…');
      // Ошибку ловим ЗДЕСЬ, а не в глобальном `bot.catch`: там она уйдёт в логи,
      // а пользователь останется с «Проверяю…» и тишиной. Кнопку жмут именно тогда,
      // когда что-то уже сломано, — молчание здесь хуже всего.
      try {
        const report = await this.diagnostics.run();
        const kb =
          report.findings.length > 0
            ? new InlineKeyboard().text(
                '🧾 Выгрузить JSON по проблемам',
                'debug:export',
              )
            : null;
        await ctx.reply(clip(formatDiagnosticsReport(report)), {
          reply_markup: kb ?? (await this.mainKeyboardForUser(ctx)),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.error(`Самопроверка упала: ${msg}`);
        await ctx.reply(
          `🛑 Самопроверка не выполнилась: ${clip(msg)}\n\n` +
            'Это само по себе признак проблемы (чаще всего — недоступна база данных). ' +
            'Остановите бота и пришлите это сообщение на разбор.',
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
      }
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('debug') || ctx.hasText(BTN_DEBUG))
      .use(debugHandler);

    const marketHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      // Аргумент-символ разбираем только из реального «/market SYMBOL» —
      // текст кнопки BTN_MARKET тоже содержит пробел и не должен приниматься за аргумент.
      const raw = ctx.message?.text?.trim() ?? '';
      const arg = raw.startsWith('/') ? raw.split(/\s+/)[1] : undefined;
      const report = await this.marketStats.getReport(arg);
      if (!report) {
        await ctx.reply('Свечи недоступны (проверьте MEXC_BASE_URL).', {
          reply_markup: await this.mainKeyboardForUser(ctx),
        });
        return;
      }
      await ctx.reply(clip(this.marketStats.formatTelegram(report)), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('market') || ctx.hasText(BTN_MARKET))
      .use(marketHandler);

    // Запуск только через ввод банка: без актуальной точки отсчёта статистика врёт.
    // BTN_AUTO_UNBLOCK — та же кнопка, но с подписью для состояния BLOCKED.
    this.bot.hears([BTN_AUTO_ON, BTN_AUTO_UNBLOCK], async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.startBankPrompt(ctx, 'start');
    });

    // BTN_AUTO_STOP — та же кнопка, но с подписью для состояния BLOCKED
    // (полная остановка без снятия блокировки kill-switch).
    this.bot.hears([BTN_AUTO_OFF, BTN_AUTO_STOP], async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.disableAutoTrade(ctx);
    });

    const autotradeStatusHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const status = await this.autoTrade.getRuntimeStatus();
      const hasKeys = Boolean(
        this.config.get<string>('futures.apiKey')?.trim(),
      );
      const mode = this.config.get<string>('futures.executionMode') ?? 'PAPER';
      const head =
        status.state === 'BLOCKED'
          ? `🛑 Заблокирован (${status.blockReason ?? 'причина не указана'})`
          : status.state === 'ON'
            ? `▶️ Работает · ${status.inMarket ? 'в рынке' : 'фильтр в кэше'}`
            : '⏹ Автоторговля выключена';
      await ctx.reply(
        `${head} · позиций ${status.openPositions} · ${mode} · ${hasKeys ? 'ключи ✓' : 'без ключей'}`,
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    };

    this.bot.command('autotrade', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const arg = ctx.message?.text?.trim().split(/\s+/)[1]?.toLowerCase();
      if (!arg || arg === 'status') {
        await autotradeStatusHandler(ctx);
        return;
      }
      if (arg === 'on') {
        await this.startBankPrompt(ctx, 'start');
        return;
      }
      if (arg === 'off') {
        await this.disableAutoTrade(ctx);
        return;
      }
      await ctx.reply('/autotrade on | off | status');
    });

    const cancelHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const uid = ctx.from?.id;
      if (uid == null) return;
      // Диалог читаем ДО очистки: без него не отличить отмену запуска от
      // отмены пересверки, а тексты у них противоположные по смыслу.
      const pending = await this.readBankPrompt(uid);
      await this.clearBankPrompt(uid);
      await ctx.reply(
        bankCancelMessage({
          intent: pending?.intent ?? 'start',
          state: await this.botUiState(),
          hadPrompt: pending != null,
        }),
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('cancel') || ctx.hasText(BTN_CANCEL_BANK))
      .use(cancelHandler);

    // Ручной запуск дневного тика вне расписания (00:05 UTC). `setEnabled` только
    // переключает флаг в BotState и ничего не запускает сам по себе — без этой
    // команды первый реальный тик пришлось бы ждать до следующего cron-запуска.
    //
    // УДАЛИТЬ ПЕРЕД LIVE (Фаза 6 плана миграции) — вместе с BTN_TICK и командой
    // 'tick' в setMyCommands ниже. Только для PAPER-тестирования (см. telegram-buttons.const.ts).
    const tickHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply('⏳ Запускаю дневной тик вручную…');
      // dailyTick() никогда не бросает наружу — он сам ловит ошибки в audit
      // (`momentum_tick_failed`), поэтому здесь просто читаем состояние после.
      await this.autoTrade.runDailyTickNow();
      const status = await this.autoTrade.getStatus();
      const equityLine =
        status.equityUsdt != null
          ? `эквити ${status.equityUsdt.toFixed(2)} USDT`
          : 'эквити н/д (нет ключей и ещё нет точки кривой/банка)';
      const nextLine = status.nextRebalanceAt
        ? `следующий ребаланс ${status.nextRebalanceAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : 'ребаланс ещё не планировался';
      await ctx.reply(
        `✅ Тик выполнен. ${equityLine} · фильтр: ${status.inMarket ? 'в рынке' : 'в кэше'} · ` +
          `позиций ${status.openPositions} · ${nextLine}. Детали — в логах и audit log.`,
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('tick') || ctx.hasText(BTN_TICK))
      .use(tickHandler);

    this.bot.on('callback_query:data', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) {
        await ctx.answerCallbackQuery();
        return;
      }
      if (ctx.callbackQuery.data.startsWith('export:')) {
        await this.handleExportCallback(ctx);
        return;
      }
      if (ctx.callbackQuery.data.startsWith('debug:')) {
        await this.handleDebugCallback(ctx);
        return;
      }
      await this.handleBankCallback(ctx);
    });

    // Последним: любой текст админа при активном диалоге — это сумма банка.
    this.bot.on('message:text', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const uid = ctx.from?.id;
      if (uid == null) return;
      const pending = await this.readBankPrompt(uid);
      if (!pending) return;
      await this.handleBankAmount(ctx, pending, ctx.message.text);
    });

    void this.bot.api
      .setMyCommands([
        { command: 'start', description: 'Меню' },
        { command: 'stats', description: 'Статистика' },
        { command: 'history', description: 'История' },
        // `/bank` здесь не регистрируем: обработчика у него нет (не было и в
        // спот-версии) — ввод банка идёт через кнопку «▶️ Включить автоторговлю».
        { command: 'market', description: 'Свечи 24h/7d/30d' },
        {
          command: 'autotrade',
          description: 'Автоторговля: on | off | status',
        },
        { command: 'cancel', description: 'Отменить ввод банка' },
        {
          command: 'debug',
          description: 'Самопроверка: всё ли работает корректно',
        },
        // УДАЛИТЬ ПЕРЕД LIVE (Фаза 6 плана миграции) — см. telegram-buttons.const.ts::BTN_TICK.
        {
          command: 'tick',
          description: 'Запустить дневной тик вручную (эквити/фильтр/ребаланс)',
        },
      ])
      .catch(() => void 0);

    const connWarn = setTimeout(() => {
      this.logger.warn('Telegram: 25с без ответа от API');
    }, 25_000);

    void this.bot
      .start({
        onStart: (info) => {
          clearTimeout(connWarn);
          this.logger.log(`Telegram: polling OK @${info.username}`);
        },
      })
      .catch((err) => {
        clearTimeout(connWarn);
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Telegram polling не запустился: ${msg}`);
      });
  }

  /**
   * Клавиатура строится по РЕАЛЬНОМУ состоянию (вкл/пауза/выкл), а не по флагу
   * autoTradeEnabled: авто-пауза флаг не гасит, и кнопка раньше врала.
   */
  private async mainKeyboardForUser(ctx: Context): Promise<Keyboard> {
    const isAdmin = this.isTelegramAdmin(ctx);
    const status = isAdmin
      ? await this.autoTrade.getRuntimeStatus()
      : { state: 'OFF' as const };
    // Кнопка «Отмена ввода банка» — только пока для админа висит pending-диалог
    // банка (после «▶️» и до ввода суммы/отмены).
    const uid = ctx.from?.id;
    const awaitingBankInput =
      isAdmin && uid != null ? (await this.readBankPrompt(uid)) != null : false;
    const layout = mainKeyboardLayout({
      state: status.state,
      // Авто-паузы у портфельной стратегии нет: перерыв в торговле — это
      // решение crash-фильтра внутри самой стратегии, а не режим бота,
      // и возобновлять его руками нельзя.
      resumable: false,
      isAdmin,
      awaitingBankInput,
    });

    const kb = new Keyboard();
    layout.forEach((row, i) => {
      if (i > 0) kb.row();
      for (const text of row) kb.text(text);
    });
    return kb.resized().persistent();
  }

  /**
   * `/stats` — состояние портфеля. Марк-цены берём ОДНИМ пакетным запросом:
   * цикл «запрос на символ» по 16 ногам ловил code 510, а он взводит глобальную
   * паузу на 60с — из-за неё весь портфель показывался как «PnL н/д», и та же
   * пауза успевала испортить дневной тик, если его запускали следом.
   */
  private async buildPortfolioReport(): Promise<string> {
    const [status, momentum, snapshot, positions] = await Promise.all([
      this.autoTrade.getRuntimeStatus(),
      this.autoTrade.getStatus(),
      this.capital.getSnapshot(),
      this.drizzle.db
        .select()
        .from(futuresPosition)
        .where(eq(futuresPosition.status, 'open')),
    ]);

    const ticks = await this.futures.getTickers(positions.map((p) => p.symbol));
    const marks: ReadonlyMap<string, FuturesTicker> = ticks.ok
      ? ticks.tickers
      : new Map<string, FuturesTicker>();
    const reportPositions: ReportPosition[] = positions.map((p) => {
      const t = marks.get(p.symbol);
      return {
        symbol: p.symbol,
        side: p.side,
        contracts: p.contracts,
        entryPrice: p.entryPrice,
        notionalUsdt: p.notionalUsdt,
        markPrice: t ? t.fairPrice || t.lastPrice : null,
      };
    });

    return formatPortfolioReport({
      state: status.state,
      blockReason: status.blockReason,
      inMarket: status.inMarket,
      lanesInMarket: momentum.lanesInMarket,
      tranches: momentum.tranches,
      equityUsdt: this.reportEquityUsdt(snapshot),
      equityMa: momentum.equityMa,
      peakEquityUsdt: momentum.peakEquityUsdt,
      drawdownPercent: momentum.drawdownPercent,
      netContributedUsdt: snapshot.summary.netContributedUsdt,
      lastFlow: snapshot.summary.lastFlow,
      realizedPnlUsdt: snapshot.realizedPnlUsdt,
      nextRebalanceAt: momentum.nextRebalanceAt,
      executionMode:
        this.config.get<string>('futures.executionMode') ?? 'PAPER',
      positions: reportPositions,
    });
  }

  /** `/withdraw` — буфер под просадку и сумма, доступная к безопасному выводу. */
  private async buildWithdrawalReport(): Promise<string> {
    const [momentum, snapshot] = await Promise.all([
      this.autoTrade.getStatus(),
      this.capital.getSnapshot(),
    ]);
    return formatWithdrawalReport({
      equityUsdt: this.reportEquityUsdt(snapshot),
      peakEquityUsdt: momentum.peakEquityUsdt,
      minWorkingBankUsdt: this.autoTrade.minWorkingBankUsdt,
      maxDrawdownPercent:
        this.config.get<number>('momentum.maxEquityDrawdownPercent') ?? 0,
      drawdownPercent: momentum.drawdownPercent,
      totalWithdrawnUsdt: snapshot.summary.withdrawalsUsdt,
      netContributedUsdt: snapshot.summary.netContributedUsdt,
    });
  }

  /**
   * Эквити для отчётов: биржа (уже с нереализованным PnL), иначе — живой
   * пересчёт «вложено + реализовано + нереализовано», тот же, что кормит
   * дневной тик в PAPER (HR-M2). Последняя точка дневной кривой сюда не
   * годится: она сделана до сегодняшних движений денег, и после пополнения
   * через `/bank` отчёт сутки показывал бы вчерашний банк против нового
   * «вложено» — то есть пополнение как убыток (баг 2026-09-20).
   */
  private reportEquityUsdt(snapshot: CapitalSnapshot): number | null {
    if (snapshot.equityUsdt != null) return snapshot.equityUsdt;
    if (snapshot.summary.entryCount === 0) return null;
    return snapshot.expectedUsdt != null && snapshot.expectedUsdt > 0
      ? snapshot.expectedUsdt
      : null;
  }

  /** `/history` — закрытые позиции и журнал ребалансов. */
  private async buildHistoryReport(): Promise<string> {
    const [closed, rebalances] = await Promise.all([
      this.drizzle.db
        .select()
        .from(futuresPosition)
        .where(eq(futuresPosition.status, 'closed'))
        .orderBy(desc(futuresPosition.closedAt))
        .limit(50),
      this.drizzle.db
        .select()
        .from(rebalanceLog)
        .orderBy(desc(rebalanceLog.ts))
        .limit(10),
    ]);

    return formatHistoryReport({
      // Запросы отсортированы по убыванию (свежие первыми), а отчёт читается
      // сверху вниз по времени — разворачиваем здесь, а не в форматтере.
      closed: closed.reverse().map((c) => ({
        symbol: c.symbol,
        side: c.side,
        closedAt: c.closedAt,
        realizedPnlUsdt: c.realizedPnlUsdt,
        notionalUsdt: c.notionalUsdt,
      })),
      rebalances: rebalances.reverse().map((r) => ({
        ts: r.ts,
        longs: Array.isArray(r.targetLongs) ? r.targetLongs.length : 0,
        shorts: Array.isArray(r.targetShorts) ? r.targetShorts.length : 0,
        orders: Array.isArray(r.ordersPlaced) ? r.ordersPlaced.length : 0,
        executionMode: r.executionMode,
      })),
    });
  }

  /**
   * Спросить банк. `intent` определяет всё поведение диалога: `start` — часть
   * запуска (в конце торговля включается), `reconcile` — только уточнение суммы,
   * состояние автоторговли не меняется (см. `bank-dialog.format.ts`).
   */
  private async startBankPrompt(ctx: Context, intent: BankPromptIntent) {
    const uid = ctx.from?.id;
    if (uid == null) return;
    const chatId = String(ctx.chat?.id ?? uid);

    const [snap, state] = await Promise.all([
      this.capital.getSnapshot(),
      this.botUiState(),
    ]);
    await this.writeBankPrompt(uid, { chatId, intent });

    // Клавиатуру шлём после writeBankPrompt — тогда mainKeyboardForUser увидит
    // pending-диалог и покажет «❌ Отмена ввода банка».
    await ctx.reply(
      bankPromptMessage({
        intent,
        state,
        equityUsdt: snap.equityUsdt,
        netContributedUsdt: snap.summary.netContributedUsdt,
        expectedUsdt: snap.expectedUsdt,
        hasPriorEntries: snap.summary.entryCount > 0,
      }),
      { reply_markup: await this.mainKeyboardForUser(ctx) },
    );
  }

  /** Сумма получена: сверяем с ожидаемой и решаем, деньги это или результат торговли. */
  private async handleBankAmount(
    ctx: Context,
    pending: BankPrompt,
    text: string,
  ) {
    const uid = ctx.from?.id;
    if (uid == null) return;

    const declared = parseBankAmount(text);
    if (declared == null) {
      await ctx.reply(
        'Не понял сумму. Пришлите положительное число, например 250 или 1 250,50. Отмена — /cancel',
      );
      return;
    }

    const preview = await this.capital.previewDeclaration(declared);
    const { classification, equityUsdt, expectedUsdt } = preview;
    // Ожидаемый банк не посчитан (цены не по всем ногам, HR-M8) — диалог
    // остаётся открытым: классифицировать сумму по неполному PnL значит
    // записать пропущенную ногу как пополнение или вывод.
    if (classification == null) {
      await ctx.reply(
        '⚠️ Цены по открытым позициям сейчас недоступны — ожидаемый банк не посчитать, ' +
          'а без него не отличить пополнение от результата торговли. ' +
          'Пришлите сумму ещё раз через минуту. Отмена — /cancel',
      );
      return;
    }

    // Первая запись и сверка не двигают капитал — подтверждать нечего.
    if (classification.kind === 'initial' || classification.kind === 'sync') {
      await this.commitBank(ctx, {
        kind: classification.kind,
        amountUsdt: classification.amountUsdt,
        declaredUsdt: declared,
        exchangeEquityUsdt: equityUsdt,
        chatId: pending.chatId,
        intent: pending.intent ?? 'start',
      });
      return;
    }

    // intent перекладываем в новую запись диалога: без этого после ввода суммы
    // пересверка превратилась бы в запуск бота.
    await this.writeBankPrompt(uid, {
      chatId: pending.chatId,
      intent: pending.intent ?? 'start',
      declaredUsdt: declared,
      amountUsdt: classification.amountUsdt,
      kind: classification.kind,
      exchangeEquityUsdt: equityUsdt,
    });

    const isDeposit = classification.kind === 'deposit';
    const lines = [
      `Введено: ${fmtUsd(declared)} USDT`,
      // До сюда доходят только deposit/withdrawal — у них ожидаемый банк всегда посчитан.
      expectedUsdt != null
        ? `Ожидалось: ${fmtUsd(expectedUsdt)} USDT (вложено ${fmtUsd(preview.summary.netContributedUsdt)} + результат торговли)`
        : '',
      equityUsdt != null ? `На бирже: ${fmtUsd(equityUsdt)} USDT` : '',
      '',
      isDeposit
        ? `Разница +${fmtUsd(classification.amountUsdt)} USDT. Это пополнение счёта?`
        : `Разница −${fmtUsd(classification.amountUsdt)} USDT. Это вывод средств?`,
      isDeposit
        ? 'Пополнение не станет прибылью — оно увеличит вложенный капитал.'
        : 'Вывод не станет убытком — он уменьшит вложенный капитал.',
    ].filter(Boolean);

    const kb = new InlineKeyboard()
      .text(isDeposit ? '💵 Да, пополнение' : '🏧 Да, вывод', 'bank:confirm')
      .row()
      .text('📈 Нет, это результат торговли', 'bank:sync')
      .row()
      .text('✖️ Отмена', 'bank:cancel');

    await ctx.reply(lines.join('\n'), { reply_markup: kb });
  }

  private async handleExportCallback(ctx: Context) {
    const data = ctx.callbackQuery?.data;
    if (data == null || !data.startsWith('export:')) {
      await ctx.answerCallbackQuery();
      return;
    }
    await ctx.answerCallbackQuery();

    const period = data.slice('export:'.length);
    const periodMs: Record<string, number> = {
      day: 24 * 60 * 60 * 1000,
      week: 7 * 24 * 60 * 60 * 1000,
      month: 30 * 24 * 60 * 60 * 1000,
    };
    const ms = periodMs[period];
    if (ms == null && period !== 'all') return;
    // Меню выбора периода больше не нужно — убираем, чтобы не копилось в чате.
    await ctx.deleteMessage().catch(() => {});
    const since = ms == null ? undefined : new Date(Date.now() - ms);

    const maxRows = 5000;
    const bundle = await this.tradeExport.buildBundle({ maxRows, since });
    const ndjson = this.tradeExport.buildNdjson(bundle);
    const buf = Buffer.from(ndjson, 'utf8');
    const name = `trades-export-${period}-${bundle.meta.generatedAt.slice(0, 10)}.ndjson`;
    const ordersLine = bundle.meta.orderTruncated
      ? `ордера: усечено до ${maxRows}`
      : `ордера: ${bundle.meta.orderCount}`;
    const posLine = `позиции: ${bundle.meta.futuresPositionCount}`;
    const equityLine = `дней эквити: ${bundle.meta.strategyEquityCount}`;
    const rebalLine = `ребалансы: ${bundle.meta.rebalanceCount}`;
    const auditLine = bundle.meta.auditLogTruncated
      ? `аудит: усечено до ${bundle.meta.auditLogCount}`
      : `аудит: ${bundle.meta.auditLogCount}`;
    const cap = `${posLine}, ${rebalLine}, ${equityLine}, ${ordersLine}, ${auditLine}.`;
    await ctx.replyWithDocument(new InputFile(buf, name), {
      caption: cap,
      reply_markup: await this.mainKeyboardForUser(ctx),
    });
  }
  /**
   * Выгрузка только по найденным проблемам. Отчёт СОБИРАЕТСЯ ЗАНОВО, а не
   * берётся из того, что показали: проверки только читают состояние, а кэш
   * между сообщениями не пережил бы рестарт и отдавал бы устаревшие числа.
   */
  private async handleDebugCallback(ctx: Context) {
    if (ctx.callbackQuery?.data !== 'debug:export') {
      await ctx.answerCallbackQuery();
      return;
    }
    await ctx.answerCallbackQuery();
    // Кнопку убираем сразу: повторное нажатие на старом отчёте собрало бы
    // второй такой же файл.
    await ctx.editMessageReplyMarkup().catch(() => {});
    await ctx.reply('⏳ Собираю выгрузку…');

    try {
      const report = await this.diagnostics.run();
      if (report.findings.length === 0) {
        await ctx.reply(
          '✅ При повторной проверке проблем не найдено — выгружать нечего.',
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
        return;
      }

      const exported = await this.diagnostics.buildFocusedExport(report);
      const buf = Buffer.from(exported.content, 'utf8');
      await ctx.replyWithDocument(new InputFile(buf, exported.fileName), {
        caption: exported.caption,
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.error(`Выгрузка по проблемам упала: ${msg}`);
      await ctx.reply(`🛑 Не удалось собрать выгрузку: ${clip(msg)}`, {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    }
  }

  private async handleBankCallback(ctx: Context) {
    const data = ctx.callbackQuery?.data;
    const uid = ctx.from?.id;
    if (data == null || !data.startsWith('bank:') || uid == null) {
      await ctx.answerCallbackQuery();
      return;
    }

    const pending = await this.readBankPrompt(uid);
    if (!pending || pending.declaredUsdt == null) {
      await ctx.answerCallbackQuery('Диалог устарел — начните заново');
      // Кнопки протухшего диалога убираем: иначе они висят в чате вечно и
      // каждое нажатие приводит к этому же бесполезному ответу.
      await ctx.editMessageReplyMarkup().catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery();
    // Выбор сделан — кнопки больше не нужны ни в одной ветке. Без этого меню
    // «Да, вывод / Нет / Отмена» оставалось активным после ответа и позволяло
    // нажать второй вариант поверх первого.
    await ctx.editMessageReplyMarkup().catch(() => {});

    const intent = pending.intent ?? 'start';
    if (data === 'bank:cancel') {
      await this.clearBankPrompt(uid);
      await ctx.reply(
        bankCancelMessage({
          intent,
          state: await this.botUiState(),
          hadPrompt: true,
        }),
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
      return;
    }

    const kind: CapitalEntryKind =
      data === 'bank:sync' ? 'sync' : (pending.kind ?? 'sync');
    await this.commitBank(ctx, {
      kind,
      amountUsdt: kind === 'sync' ? 0 : (pending.amountUsdt ?? 0),
      declaredUsdt: pending.declaredUsdt,
      exchangeEquityUsdt: pending.exchangeEquityUsdt ?? null,
      chatId: pending.chatId,
      intent,
    });
  }

  /**
   * Запись в журнал капитала. Автоторговлю включает ТОЛЬКО диалог запуска
   * (`intent === 'start'`): пересверка банка — это уточнение суммы, а не команда
   * «работай» (инцидент 2026-08-02, см. `bank-dialog.format.ts`).
   */
  private async commitBank(
    ctx: Context,
    p: {
      kind: CapitalEntryKind;
      amountUsdt: number;
      declaredUsdt: number;
      exchangeEquityUsdt: number | null;
      chatId: string;
      intent: BankPromptIntent;
    },
  ) {
    const uid = ctx.from?.id;
    const { entryId, summary } = await this.capital.recordEntry({
      kind: p.kind,
      amountUsdt: p.amountUsdt,
      declaredUsdt: p.declaredUsdt,
      exchangeEquityUsdt: p.exchangeEquityUsdt,
      telegramId: uid != null ? String(uid) : undefined,
    });
    if (uid != null) await this.clearBankPrompt(uid);

    if (bankDialogEnablesTrading(p.intent)) {
      await this.autoTrade.setEnabled(true, p.chatId);
    } else {
      // Состояние торговли не трогаем, но чат для алертов запоминаем: без него
      // circuit breaker некому будет сообщить, если бота включали из другого чата.
      await this.autoTrade.rememberNotifyChat(p.chatId);
    }

    // Деньги пришли/ушли — портфель пересобирается под новый банк сразу, а не
    // через транш (HR-M9 п.6). Итог — в том же сообщении с клавиатурой (HR-8).
    const resize = bankDialogResizesPortfolio(p.intent, p.kind)
      ? await this.autoTrade.applyCapitalChange(entryId)
      : null;

    await ctx.reply(
      bankCommitMessage({
        intent: p.intent,
        // Состояние читаем ПОСЛЕ операции: при запуске оно уже ON, при
        // пересверке — то, каким было (в том числе OFF или BLOCKED).
        state: await this.botUiState(),
        kind: p.kind,
        declaredUsdt: p.declaredUsdt,
        amountUsdt: p.amountUsdt,
        netContributedUsdt: summary.netContributedUsdt,
        minWorkingBankUsdt: this.autoTrade.minWorkingBankUsdt,
        resize,
      }),
      { reply_markup: await this.mainKeyboardForUser(ctx) },
    );
  }

  /** Состояние бота для текстов диалога банка — тот же источник, что у клавиатуры. */
  private async botUiState(): Promise<BankDialogBotState> {
    const status = await this.autoTrade.getRuntimeStatus();
    return status.state;
  }

  /**
   * Выключение автоторговли с ЯВНЫМ подтверждением. Раньше здесь стоял только
   * `setEnabled(false)` с комментарием, что подтверждение шлёт сам сервис, —
   * у momentum-версии такого уведомления нет. Кнопка отвечала молчанием, из-за
   * чего её жали повторно, а клавиатура оставалась от прежнего состояния и
   * показывала «Выключить» уже выключенному боту (инцидент 2026-08-02).
   */
  private async disableAutoTrade(ctx: Context) {
    await this.autoTrade.setEnabled(false);
    const [status, open] = await Promise.all([
      this.autoTrade.getRuntimeStatus(),
      this.openPositionsSummary(),
    ]);
    await ctx.reply(
      autoTradeOffMessage({
        openPositions: open.count,
        openNotionalUsdt: open.notionalUsdt,
        blocked: status.state === 'BLOCKED',
      }),
      { reply_markup: await this.mainKeyboardForUser(ctx) },
    );
  }

  /** Сколько и на какую сумму открыто сейчас — для честного текста выключения. */
  private async openPositionsSummary(): Promise<{
    count: number;
    notionalUsdt: number;
  }> {
    const rows = await this.drizzle.db
      .select({ notionalUsdt: futuresPosition.notionalUsdt })
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));
    return {
      count: rows.length,
      notionalUsdt: rows.reduce((s, r) => s + r.notionalUsdt, 0),
    };
  }

  private bankPromptKey(uid: number): string {
    return `telegram:bank_prompt:${uid}`;
  }

  private get bankPromptTtlMs(): number {
    return this.config.get<number>('capital.promptTtlMs') ?? 600_000;
  }

  private async writeBankPrompt(uid: number, value: BankPrompt) {
    const client = this.redis.getClient();
    if (client) {
      try {
        await client.set(
          this.bankPromptKey(uid),
          JSON.stringify(value),
          'PX',
          this.bankPromptTtlMs,
        );
        return;
      } catch {
        /* fall through to local cache */
      }
    }
    this.bankPromptsLocal.set(uid, {
      value,
      expiresAt: Date.now() + this.bankPromptTtlMs,
    });
  }

  private async readBankPrompt(uid: number): Promise<BankPrompt | null> {
    const client = this.redis.getClient();
    if (client) {
      try {
        const raw = await client.get(this.bankPromptKey(uid));
        return raw ? (JSON.parse(raw) as BankPrompt) : null;
      } catch {
        /* fall through to local cache */
      }
    }
    const local = this.bankPromptsLocal.get(uid);
    if (!local) return null;
    if (local.expiresAt <= Date.now()) {
      this.bankPromptsLocal.delete(uid);
      return null;
    }
    return local.value;
  }

  private async clearBankPrompt(uid: number) {
    const client = this.redis.getClient();
    if (client) {
      try {
        await client.del(this.bankPromptKey(uid));
      } catch {
        /* fall through to local cache */
      }
    }
    this.bankPromptsLocal.delete(uid);
  }

  async onModuleDestroy() {
    await this.bot?.stop();
    this.bot = undefined;
  }

  private async claimUpdateOnce(updateId: number): Promise<boolean> {
    const client = this.redis.getClient();
    if (client) {
      try {
        const key = `telegram:update_claim:${updateId}`;
        const ok = await client.set(key, '1', 'EX', 600, 'NX');
        return ok === 'OK';
      } catch {
        /* fall through to local cache */
      }
    }
    if (this.claimedUpdateIdsLocal.has(updateId)) return false;
    this.claimedUpdateIdsLocal.add(updateId);
    setTimeout(() => this.claimedUpdateIdsLocal.delete(updateId), 600_000);
    return true;
  }

  private async upsertUser(ctx: Context) {
    const id = ctx.from?.id;
    if (id == null) return;
    const now = new Date();
    await this.drizzle.db
      .insert(telegramUser)
      .values({
        id: randomUUID(),
        telegramId: String(id),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
  }

  private isTelegramAdmin(ctx: Context): boolean {
    const uid = ctx.from?.id;
    const admins = this.config.get<string[]>('adminTelegramIds') ?? [];
    return uid != null && admins.length > 0 && admins.includes(String(uid));
  }
}

function clip(s: string): string {
  return s.length > MAX_MSG ? s.slice(0, MAX_MSG) + '…' : s;
}

function fmtUsd(n: number): string {
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
