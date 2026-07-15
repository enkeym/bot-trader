import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, Context, InlineKeyboard, InputFile, Keyboard } from 'grammy';
import {
  AutoTradeService,
  statusMessage,
} from '../autotrade/auto-trade.service';
import { MarketStatsService } from '../market/market-stats.service';
import { randomUUID } from 'crypto';
import { DrizzleService } from '../drizzle/drizzle.service';
import { telegramUser } from '../drizzle/schema';
import { CapitalService } from '../capital/capital.service';
import {
  CapitalEntryKind,
  parseBankAmount,
} from '../capital/capital-ledger.util';
import { RedisService } from '../redis/redis.service';
import { SimulationService } from '../order/simulation.service';
import { TradeExportService } from '../order/trade-export.service';
import { FxService } from '../fx/fx.service';
import { RiskService } from '../risk/risk.service';

import {
  BTN_AUTO_OFF,
  BTN_AUTO_ON,
  BTN_AUTO_RESUME,
  BTN_AUTO_STOP,
  BTN_AUTO_UNBLOCK,
  BTN_AUTOTRADE_STATUS,
  BTN_BANK,
  BTN_CANCEL_BANK,
  BTN_EXPORT,
  BTN_HISTORY,
  BTN_MARKET,
  BTN_RECONCILE,
  BTN_STATS,
  mainKeyboardLayout,
} from './telegram-buttons.const';

const MAX_MSG = 4000;

/** Незавершённый диалог ввода банка: сумма получена, ждём подтверждения типа операции. */
interface BankPrompt {
  chatId: string;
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
    private readonly simulation: SimulationService,
    private readonly drizzle: DrizzleService,
    private readonly autoTrade: AutoTradeService,
    private readonly redis: RedisService,
    private readonly marketStats: MarketStatsService,
    private readonly tradeExport: TradeExportService,
    private readonly capital: CapitalService,
    private readonly fx: FxService,
    private readonly risk: RiskService,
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
      const text = await this.simulation.buildTelegramTradingReport();
      await ctx.reply(clip(text), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    const historyHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const text = await this.simulation.buildTelegramTradingHistoryReport();
      await ctx.reply(clip(text), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };

    this.bot.command('start', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.upsertUser(ctx);
      await ctx.reply(
        'Трейдер MEXC Spot · /stats /history /market /autotrade',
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

    const exportHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const maxRows = 5000;
      const bundle = await this.tradeExport.buildBundle(maxRows);
      const json = this.tradeExport.buildJsonPretty(bundle);
      const buf = Buffer.from(json, 'utf8');
      const name = `trades-export-${bundle.meta.generatedAt.slice(0, 10)}.json`;
      const cap = bundle.meta.truncated
        ? `Усечено до ${maxRows} записей.`
        : `Записей: ${bundle.meta.rowCount}.`;
      await ctx.replyWithDocument(new InputFile(buf, name), {
        caption: cap,
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };

    this.bot.filter((ctx) => ctx.hasText(BTN_EXPORT)).use(exportHandler);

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
      await this.startBankPrompt(ctx);
    });

    // BTN_AUTO_STOP — та же кнопка, но с подписью для состояния BLOCKED
    // (полная остановка без снятия блокировки kill-switch).
    this.bot.hears([BTN_AUTO_OFF, BTN_AUTO_STOP], async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      // Единственное подтверждение шлёт AutoTradeService.setEnabled →
      // notifyStateChange, повторный ctx.reply тут дублировал сообщение.
      await this.autoTrade.setEnabled(false);
    });

    // Снять авто-паузу (серия убытков), не выключая и не включая автоторговлю.
    this.bot.hears(BTN_AUTO_RESUME, async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.autoTrade.resumeFromPause();
      const status = await this.autoTrade.getRuntimeStatus();
      await ctx.reply(statusMessage(status), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    });

    const autotradeStatusHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const status = await this.autoTrade.getRuntimeStatus();
      const hasKeys = Boolean(this.config.get<string>('mexc.apiKey')?.trim());
      await ctx.reply(
        `${statusMessage(status)} · ${hasKeys ? 'ключи ✓' : 'без ключей'}`,
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    };
    this.bot
      .filter((ctx) => ctx.hasText(BTN_AUTOTRADE_STATUS))
      .use(autotradeStatusHandler);

    this.bot.command('autotrade', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const arg = ctx.message?.text?.trim().split(/\s+/)[1]?.toLowerCase();
      if (!arg || arg === 'status') {
        await autotradeStatusHandler(ctx);
        return;
      }
      if (arg === 'on') {
        await this.startBankPrompt(ctx);
        return;
      }
      if (arg === 'off') {
        // Единственное подтверждение шлёт AutoTradeService.setEnabled →
        // notifyStateChange, повторный ctx.reply тут дублировал сообщение.
        await this.autoTrade.setEnabled(false);
        return;
      }
      await ctx.reply('/autotrade on | off | status');
    });

    // Ручное восстановление позиции, когда автосверка филла с биржей зависла,
    // а покупка по факту подтверждена балансом на MEXC (см. /autotrade status).
    // Кнопка BTN_RECONCILE только показывает подсказку — числа отправляются
    // отдельным сообщением («/reconcile <кол-во> <цена>»), кнопка их не собирает.
    const reconcileHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const raw = ctx.message?.text?.trim() ?? '';
      const args = raw.startsWith('/') ? raw.split(/\s+/).slice(1) : [];
      const quantity = Number(args[0]);
      const avgPrice = Number(args[1]);
      if (
        args.length < 2 ||
        !Number.isFinite(quantity) ||
        !Number.isFinite(avgPrice)
      ) {
        await ctx.reply(
          'Использование: /reconcile <количество> <средняя_цена>\n' +
            'Например: /reconcile 0.1 331.5\n\n' +
            'Количество и цену берите из истории сделок на MEXC для ' +
            'неподтверждённого ордера.',
        );
        return;
      }
      const result = await this.simulation.manualReconcileBuy({
        quantity,
        avgPrice,
      });
      await ctx.reply(result.message, {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('reconcile') || ctx.hasText(BTN_RECONCILE))
      .use(reconcileHandler);

    const bankHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply(await this.buildBankReport(), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('bank') || ctx.hasText(BTN_BANK))
      .use(bankHandler);

    const cancelHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const uid = ctx.from?.id;
      if (uid == null) return;
      const hadPrompt = (await this.readBankPrompt(uid)) != null;
      await this.clearBankPrompt(uid);
      await ctx.reply(
        hadPrompt
          ? 'Ввод банка отменён — автоторговля не включена.'
          : 'Нечего отменять — диалог ввода банка не запущен.',
        { reply_markup: await this.mainKeyboardForUser(ctx) },
      );
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('cancel') || ctx.hasText(BTN_CANCEL_BANK))
      .use(cancelHandler);

    this.bot.on('callback_query:data', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) {
        await ctx.answerCallbackQuery();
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
        { command: 'bank', description: 'Банк и вложенный капитал' },
        { command: 'market', description: 'Свечи 24h/7d/30d' },
        { command: 'autotrade', description: 'Автоторговля: on | off | status' },
        { command: 'cancel', description: 'Отменить ввод банка' },
        {
          command: 'reconcile',
          description: 'Восстановить позицию вручную: <кол-во> <цена>',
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
      : { state: 'OFF' as const, resumable: false };
    const layout = mainKeyboardLayout({
      state: status.state,
      resumable: status.resumable,
      isAdmin,
    });

    const kb = new Keyboard();
    layout.forEach((row, i) => {
      if (i > 0) kb.row();
      for (const text of row) kb.text(text);
    });
    return kb.resized().persistent();
  }

  /** Спросить банк. Автоторговля включится только после записи в журнал капитала. */
  private async startBankPrompt(ctx: Context) {
    const uid = ctx.from?.id;
    if (uid == null) return;
    const chatId = String(ctx.chat?.id ?? uid);

    const snap = await this.capital.getSnapshot();
    await this.writeBankPrompt(uid, { chatId });

    const lines = [
      '💼 Укажите текущий банк в USDT — с него считается статистика.',
      snap.equityUsdt != null
        ? `На бирже сейчас: ${fmtUsd(snap.equityUsdt)} USDT`
        : 'Эквити с биржи недоступно (нет ключей или API молчит).',
    ];
    if (snap.summary.entryCount > 0) {
      lines.push(
        `Вложено ранее: ${fmtUsd(snap.summary.netContributedUsdt)} USDT · ожидаемый банк: ${fmtUsd(snap.expectedUsdt)} USDT`,
      );
    } else {
      lines.push('Это первая запись — она станет точкой отсчёта прибыли.');
    }
    lines.push('', 'Пришлите число сообщением. Отмена — /cancel');

    await ctx.reply(lines.join('\n'));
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

    // Первая запись и сверка не двигают капитал — подтверждать нечего.
    if (classification.kind === 'initial' || classification.kind === 'sync') {
      await this.commitBank(ctx, {
        kind: classification.kind,
        amountUsdt: classification.amountUsdt,
        declaredUsdt: declared,
        exchangeEquityUsdt: equityUsdt,
        chatId: pending.chatId,
      });
      return;
    }

    await this.writeBankPrompt(uid, {
      chatId: pending.chatId,
      declaredUsdt: declared,
      amountUsdt: classification.amountUsdt,
      kind: classification.kind,
      exchangeEquityUsdt: equityUsdt,
    });

    const isDeposit = classification.kind === 'deposit';
    const lines = [
      `Введено: ${fmtUsd(declared)} USDT`,
      `Ожидалось: ${fmtUsd(expectedUsdt)} USDT (вложено ${fmtUsd(preview.summary.netContributedUsdt)} + результат торговли)`,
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
      return;
    }
    await ctx.answerCallbackQuery();

    if (data === 'bank:cancel') {
      await this.clearBankPrompt(uid);
      await ctx.reply('Ввод банка отменён — автоторговля не включена.', {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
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
    });
  }

  /** Запись в журнал + запуск автоторговли: одно без другого не имеет смысла. */
  private async commitBank(
    ctx: Context,
    p: {
      kind: CapitalEntryKind;
      amountUsdt: number;
      declaredUsdt: number;
      exchangeEquityUsdt: number | null;
      chatId: string;
    },
  ) {
    const uid = ctx.from?.id;
    const summary = await this.capital.recordEntry({
      kind: p.kind,
      amountUsdt: p.amountUsdt,
      declaredUsdt: p.declaredUsdt,
      exchangeEquityUsdt: p.exchangeEquityUsdt,
      telegramId: uid != null ? String(uid) : undefined,
    });
    if (uid != null) await this.clearBankPrompt(uid);

    await this.autoTrade.setEnabled(true, p.chatId);

    const head: Record<CapitalEntryKind, string> = {
      initial: `✅ Стартовый банк: ${fmtUsd(p.declaredUsdt)} USDT`,
      deposit: `✅ Пополнение +${fmtUsd(p.amountUsdt)} USDT учтено`,
      withdrawal: `✅ Вывод −${fmtUsd(p.amountUsdt)} USDT учтён`,
      sync: `✅ Банк сверен: ${fmtUsd(p.declaredUsdt)} USDT`,
    };

    // Ниже этого банка каждый вход упирается в notional_below_min — молча (§4.1).
    const minBank = this.risk.minWorkingBankUsdt;
    const belowMinBank = minBank > 0 && summary.netContributedUsdt < minBank;

    await ctx.reply(
      [
        head[p.kind],
        `Вложенный капитал: ${fmtUsd(summary.netContributedUsdt)} USDT`,
        ...(belowMinBank
          ? [
              '',
              `⚠️ С банком ${fmtUsd(summary.netContributedUsdt)} USDT входы будут невозможны или очень редки — ` +
                `минимум ≈ ${fmtUsd(minBank)} USDT при текущих настройках риска.`,
            ]
          : []),
        '',
        '▶️ Работает',
      ].join('\n'),
      { reply_markup: await this.mainKeyboardForUser(ctx) },
    );
  }

  /** Отчёт /bank: сколько вложено, сколько на счёте, сколько заработано. */
  private async buildBankReport(): Promise<string> {
    const snap = await this.capital.getSnapshot();
    if (snap.summary.entryCount === 0) {
      return 'Банк не задан. Нажмите «▶️ Включить автоторговлю» и укажите сумму — с неё начнётся статистика.';
    }

    const s = snap.summary;
    const rubRate = await this.fx.getUsdtRubRate();
    // Учёт всегда в USDT; рубли — витрина по live-курсу (скрывается, если курс недоступен).
    const rub = (usdt: number): string =>
      rubRate != null
        ? ` (≈ ${Math.round(usdt * rubRate).toLocaleString('ru-RU')} ₽)`
        : '';

    const lines = [
      `🏦 Первый банк: ${fmtUsd(s.firstBankUsdt)} USDT${s.firstEntryAt ? ` (${s.firstEntryAt.toLocaleDateString('ru-RU')})` : ''}`,
      `💵 Пополнения: ${fmtUsd(s.depositsUsdt)} · 🏧 Выводы: ${fmtUsd(s.withdrawalsUsdt)}`,
      `📥 Вложено (net): ${fmtUsd(s.netContributedUsdt)} USDT${rub(s.netContributedUsdt)}`,
      '',
      snap.equityUsdt != null
        ? `💼 Сейчас на счёте: ${fmtUsd(snap.equityUsdt)} USDT${rub(snap.equityUsdt)}`
        : '💼 Сейчас на счёте: эквити недоступно',
    ];

    if (snap.pnlUsdt != null) {
      const pct =
        snap.pnlPercent != null ? ` (${fmtSigned(snap.pnlPercent)}%)` : '';
      lines.push(`💰 Прибыль от банка: ${fmtSigned(snap.pnlUsdt)} USDT${pct}`);
    }
    lines.push(
      `📊 По сделкам: ${fmtSigned(snap.realizedPnlUsdt)} USDT закрыто · ${fmtSigned(snap.unrealizedPnlUsdt)} USDT в позиции`,
    );
    if (rubRate != null) {
      lines.push(`💱 Курс: 1 USDT ≈ ${rubRate.toLocaleString('ru-RU')} ₽`);
    }
    return lines.join('\n');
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

  async sendAlert(text: string) {
    const chatId = this.config.get<string>('telegramAlertChatId');
    if (!this.bot || !chatId) return;
    await this.bot.api.sendMessage(chatId, clip(text));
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

function fmtSigned(n: number): string {
  return `${n >= 0 ? '+' : '−'}${fmtUsd(Math.abs(n))}`;
}
