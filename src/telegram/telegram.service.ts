import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, Context, InputFile, Keyboard } from 'grammy';
import { AutoTradeService } from '../autotrade/auto-trade.service';
import { BankService } from '../bank/bank.service';
import { MarketStatsService } from '../market/market-stats.service';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, telegramUser } from '../drizzle/schema';
import { RedisService } from '../redis/redis.service';
import { SimulationService } from '../order/simulation.service';
import { TradeExportService } from '../order/trade-export.service';
import { UsdtRubOracleService } from '../oracle/usdt-rub.service';
import { PairScannerService } from '../pair-scanner/pair-scanner.service';
import { GigaChatService } from '../ai/gigachat.service';
import { HealthCheckService } from '../health/health-check.service';

const MAX_MSG = 4000;

const BTN_AUTO_ON = '▶️ Включить автоторговлю';
const BTN_AUTO_OFF = '⏹ Выключить автоторговлю';
const BTN_STATS = '📊 Статистика';
const BTN_HISTORY = '📜 История';
const BTN_EXPORT = '📦 Выгрузка JSON';
const BTN_BANK = '💰 Банк';
const BTN_MARKET = '📈 Рынок';
const BTN_PICK_PAIR = '🔁 Подобрать пару';
const BTN_SELFTEST = '❤️ Self-test';

@Injectable()
export class TelegramService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(TelegramService.name);
  private bot?: Bot;
  private readonly claimedUpdateIdsLocal = new Set<number>();

  constructor(
    private readonly config: ConfigService,
    private readonly simulation: SimulationService,
    private readonly drizzle: DrizzleService,
    private readonly autoTrade: AutoTradeService,
    private readonly redis: RedisService,
    private readonly marketStats: MarketStatsService,
    private readonly tradeExport: TradeExportService,
    private readonly bank: BankService,
    private readonly oracle: UsdtRubOracleService,
    private readonly pairScanner: PairScannerService,
    private readonly ai: GigaChatService,
    private readonly health: HealthCheckService,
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
      const greet = (await this.bank.isInitialized())
        ? 'Трейдер Bybit Spot · /stats /history /market /bank /autotrade'
        : 'Банк не задан. Установите: /bank set 10000';
      await ctx.reply(greet, {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    });

    const bankHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const text = ctx.message?.text?.trim() ?? '';
      const parts = text.split(/\s+/);
      const arg = parts[1]?.toLowerCase();
      if (arg === 'set' && parts[2]) {
        const amount = parseFloat(parts[2].replace(',', '.'));
        if (!(amount > 0)) {
          await ctx.reply('Использование: /bank set 10000', {
            reply_markup: await this.mainKeyboardForUser(ctx),
          });
          return;
        }
        await this.bank.setInitial(amount);
        await ctx.reply(`✅ Банк установлен: ${formatRub(amount)} ₽`, {
          reply_markup: await this.mainKeyboardForUser(ctx),
        });
        return;
      }
      if (arg === 'reset') {
        await this.bank.reset();
        await ctx.reply('🗑 Банк сброшен. Установите: /bank set 10000', {
          reply_markup: await this.mainKeyboardForUser(ctx),
        });
        return;
      }
      const snap = await this.bank.getSnapshot();
      const rate = await this.oracle.getUsdtRub();
      if (snap.initialRub == null) {
        await ctx.reply(
          'Банк не задан.\nУстановите: /bank set 10000\nКурс USDT/RUB ≈ ' +
            rate.rate.toFixed(2) +
            ` (${rate.source})`,
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
        return;
      }
      const initialRub = snap.initialRub;
      const currentRub = snap.currentRub ?? initialRub;
      const deltaRub = currentRub - initialRub;
      const deltaPct = initialRub > 0 ? (deltaRub / initialRub) * 100 : 0;
      const sign = deltaRub >= 0 ? '+' : '';
      const usdt = rate.rate > 0 ? currentRub / rate.rate : NaN;
      const lines = [
        `💰 Банк: ${formatRub(currentRub)} ₽`,
        `   стартовый: ${formatRub(initialRub)} ₽`,
        `   изменение: ${sign}${formatRub(deltaRub)} ₽ (${sign}${deltaPct.toFixed(2)}%)`,
        `📉 USDT/RUB ≈ ${rate.rate.toFixed(2)} (${rate.source})`,
        Number.isFinite(usdt) ? `≈ ${usdt.toFixed(2)} USDT` : '',
        '',
        'Команды: /bank set <сумма> · /bank reset',
      ].filter(Boolean);
      await ctx.reply(lines.join('\n'), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    this.bot
      .filter(
        (ctx) =>
          ctx.hasCommand('bank') ||
          ctx.hasCommand('банк') ||
          ctx.hasText(BTN_BANK),
      )
      .use(bankHandler);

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
      const text = ctx.message?.text?.trim() ?? '';
      const arg = text.split(/\s+/)[1];
      const report = await this.marketStats.getReport(arg);
      if (!report) {
        await ctx.reply(
          'Свечи недоступны — проверьте Bybit и Binance fallback.',
          {
            reply_markup: await this.mainKeyboardForUser(ctx),
          },
        );
        return;
      }
      await ctx.reply(clip(this.marketStats.formatTelegram(report)), {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('market') || ctx.hasText(BTN_MARKET))
      .use(marketHandler);

    this.bot.hears(BTN_AUTO_ON, async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const chatId = String(ctx.chat?.id ?? ctx.from?.id ?? '');
      await this.autoTrade.setEnabled(true, chatId);
      await ctx.reply('▶️ Работает', {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    });

    this.bot.hears(BTN_AUTO_OFF, async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await this.autoTrade.setEnabled(false);
      await ctx.reply('⏹ Остановлено', {
        reply_markup: await this.mainKeyboardForUser(ctx),
      });
    });

    this.bot.command('autotrade', async (ctx) => {
      if (!this.isTelegramAdmin(ctx)) return;
      const arg = ctx.message?.text?.trim().split(/\s+/)[1]?.toLowerCase();
      if (!arg || arg === 'status') {
        const st = await this.autoTrade.getState();
        const hasKeys = Boolean(
          this.config.get<string>('bybit.apiKey')?.trim(),
        );
        await ctx.reply(
          `Авто: ${st.autoTradeEnabled ? 'ВКЛ' : 'ВЫКЛ'} · ${hasKeys ? 'ключи ✓' : 'без ключей'}`,
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
        return;
      }
      if (arg === 'on') {
        const chatId = String(ctx.chat?.id ?? ctx.from?.id ?? '');
        await this.autoTrade.setEnabled(true, chatId);
        await ctx.reply('▶️ Работает', {
          reply_markup: await this.mainKeyboardForUser(ctx),
        });
        return;
      }
      if (arg === 'off') {
        await this.autoTrade.setEnabled(false);
        await ctx.reply('⏹ Остановлено', {
          reply_markup: await this.mainKeyboardForUser(ctx),
        });
        return;
      }
      await ctx.reply('/autotrade on | off | status');
    });

    const scanHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply('🔍 Сканирую USDT-пары…');
      try {
        const state = await this.drizzle.db
          .select({ activeSymbol: botState.activeSymbol })
          .from(botState)
          .where(eq(botState.id, 'default'))
          .limit(1)
          .then((r) => r[0] ?? null);
        const active = (
          state?.activeSymbol ??
          this.config.get<string>('binance.spotSymbol') ??
          'BTCUSDT'
        ).toUpperCase();

        const scan = await this.pairScanner.scanCandidates(active);
        if (scan.candidates.length === 0) {
          await ctx.reply(
            `Кандидатов нет (проверено ${scan.inspected}, отсеяно ${scan.filteredOut}).`,
          );
          return;
        }

        const lines = scan.candidates.map(
          (c, i) =>
            `${i + 1}. ${c.symbol} · score=${c.score.toFixed(1)} · ATR%=${c.atrPercent1h.toFixed(2)} · ADX1h=${c.adx14_1h.toFixed(1)} · ADX4h=${c.adx14_4h.toFixed(1)} · RSI1h=${c.rsi14_1h.toFixed(1)} · vol=${Math.round(c.quoteVolume24h).toLocaleString('en-US')} USDT`,
        );

        const ai = await this.ai.pickTradablePair({
          activeSymbol: active,
          consecutiveSkips: 0,
          lastSkipReason: 'manual_scan',
          candidates: scan.candidates.map((c) => ({
            symbol: c.symbol,
            lastPrice: c.lastPrice,
            priceChangePct24h: c.priceChangePct24h,
            quoteVolume24h: c.quoteVolume24h,
            atrPercent1h: c.atrPercent1h,
            adx14_1h: c.adx14_1h,
            adx14_4h: c.adx14_4h,
            rsi14_1h: c.rsi14_1h,
          })),
        });

        const aiLine = ai.consulted
          ? `AI: ${ai.action} ${ai.symbol ?? ''} · conf=${ai.confidence ?? '—'} · ${ai.reason}`
          : `AI: fail-open (${ai.reason})`;

        await ctx.reply(
          [
            `Активная пара: ${active}`,
            `Кандидаты (${scan.candidates.length}/${scan.inspected}):`,
            ...lines,
            '',
            aiLine,
          ].join('\n'),
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Ошибка сканирования: ${msg}`);
      }
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('scan') || ctx.hasText(BTN_PICK_PAIR))
      .use(scanHandler);

    const selftestHandler = async (ctx: Context) => {
      if (!this.isTelegramAdmin(ctx)) return;
      await ctx.reply('❤️ Проверяю компоненты…');
      try {
        const report = await this.health.run();
        const icon = (s: string) =>
          s === 'ok' ? '✅' : s === 'warn' ? '⚠️' : '❌';
        const lines = report.items.map(
          (i) => `${icon(i.status)} ${i.name} · ${i.latencyMs}ms · ${i.detail}`,
        );
        const summary =
          report.overall === 'ok'
            ? '✅ Всё ок'
            : report.overall === 'warn'
              ? '⚠️ С деградацией'
              : '❌ Есть отказы';
        await ctx.reply(
          [`${summary} (${report.takenMs}ms)`, '', ...lines].join('\n'),
          { reply_markup: await this.mainKeyboardForUser(ctx) },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Self-test ошибка: ${msg}`);
      }
    };
    this.bot
      .filter((ctx) => ctx.hasCommand('selftest') || ctx.hasText(BTN_SELFTEST))
      .use(selftestHandler);

    void this.bot.api
      .setMyCommands([
        { command: 'start', description: 'Меню' },
        { command: 'stats', description: 'Статистика' },
        { command: 'history', description: 'История' },
        { command: 'market', description: 'Свечи 24h/7d/30d' },
        { command: 'bank', description: 'Банк (RUB)' },
        { command: 'scan', description: 'Подобрать пару (AI)' },
        { command: 'selftest', description: 'Self-test всех сервисов' },
        { command: 'autotrade', description: 'Автоторговля' },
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

  private async mainKeyboardForUser(ctx: Context): Promise<Keyboard> {
    if (!this.isTelegramAdmin(ctx)) {
      return new Keyboard()
        .text(BTN_STATS)
        .text(BTN_HISTORY)
        .resized()
        .persistent();
    }
    const st = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, 'default'))
      .limit(1)
      .then((r) => r[0] ?? null);
    const on = st?.autoTradeEnabled ?? false;
    return new Keyboard()
      .text(BTN_STATS)
      .text(BTN_HISTORY)
      .row()
      .text(BTN_BANK)
      .text(BTN_MARKET)
      .row()
      .text(BTN_PICK_PAIR)
      .text(BTN_SELFTEST)
      .row()
      .text(BTN_EXPORT)
      .row()
      .text(on ? BTN_AUTO_OFF : BTN_AUTO_ON)
      .resized()
      .persistent();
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

function formatRub(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
