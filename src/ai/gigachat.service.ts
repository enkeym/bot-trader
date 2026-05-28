import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { type AxiosRequestConfig } from 'axios';
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { Agent as HttpsAgent } from 'https';

export interface AiEntryContext {
  symbol: string;
  markPrice: number;
  ema20: number;
  ema50: number;
  ema200: number;
  ema20_4h: number;
  ema50_4h: number;
  /** Разница EMA50(4h) текущая vs N свечей назад — оценка силы тренда. */
  ema50Slope4h: number;
  rsi14: number;
  /** RSI(14) предыдущей свечи — для определения разворота. */
  rsi14Prev: number;
  adx14: number;
  atr14: number;
  atrPercent?: number;
  slPercent: number;
  /** Ближний тейк (частичная фиксация ~50%). */
  tp1Percent: number;
  /** Дальний тейк (остаток позиции). */
  tp2Percent: number;
  /** Скор техстратегии (0..~100). */
  score: number;
  /** Глубина отката к EMA20(1h) в долях ATR (>0 — дип к/ниже EMA20). */
  pullbackDepthAtr: number;
  trend4hUp: boolean;
  recentCloses1h: number[];
  recentCloses4h: number[];
}

export interface AiDecision {
  action: 'BUY' | 'SKIP' | null;
  confidence: number | null;
  reason: string;
  consulted: boolean;
}

export interface AiPairCandidateBrief {
  symbol: string;
  lastPrice: number;
  priceChangePct24h: number;
  quoteVolume24h: number;
  atrPercent1h: number;
  adx14_1h: number;
  adx14_4h: number;
  rsi14_1h: number;
}

export interface AiPairPickContext {
  activeSymbol: string;
  consecutiveSkips: number;
  lastSkipReason: string;
  candidates: AiPairCandidateBrief[];
}

export interface AiPairDecision {
  action: 'SELECT' | 'SKIP' | null;
  symbol: string | null;
  confidence: number | null;
  reason: string;
  consulted: boolean;
}

type CacheEntry = { at: number; decision: AiDecision };
type RateLimitState = { blockedUntil: number };
type TokenState = { token: string; expiresAt: number };

const REQUEST_TIMEOUT_MS = 12_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;

/**
 * GigaChat (Сбер): подтверждение входа. Fail-open при ошибках.
 */
@Injectable()
export class GigaChatService {
  private readonly log = new Logger(GigaChatService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly rate: RateLimitState = { blockedUntil: 0 };
  private tokenState: TokenState | null = null;
  private tokenRefreshPromise: Promise<string | null> | null = null;
  private httpsAgent: HttpsAgent | null = null;

  constructor(private readonly config: ConfigService) {}

  private enabled(): boolean {
    const flag = this.config.get<boolean>('ai.gigachat.enabled') ?? false;
    const auth = this.config.get<string>('ai.gigachat.auth')?.trim() ?? '';
    return flag && auth.length > 0;
  }

  async confirmEntry(ctx: AiEntryContext): Promise<AiDecision> {
    if (!this.enabled()) return failOpen('gigachat_disabled');
    if (Date.now() < this.rate.blockedUntil) {
      return failOpen('gigachat_rate_limited');
    }

    const cacheKey = this.buildCacheKey(ctx);
    const ttl = this.config.get<number>('ai.gigachat.cacheMs') ?? 600_000;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < ttl) {
      return cached.decision;
    }

    const token = await this.ensureToken();
    if (!token) return failOpen('gigachat_oauth_failed');

    const decision = await this.requestDecision(ctx, token);
    if (decision.consulted) {
      this.cache.set(cacheKey, { at: Date.now(), decision });
    }
    return decision;
  }

  private async requestDecision(
    ctx: AiEntryContext,
    token: string,
  ): Promise<AiDecision> {
    const prompt = buildPrompt(ctx);
    const text = await this.chatJson({
      token,
      system:
        'Ты — строгий риск-менеджер крипто-трейдинга. Твоя задача — ' +
        'отсеивать слабые входы. По умолчанию ты скептичен. Отвечаешь ' +
        'СТРОГО валидным JSON без комментариев: ' +
        '{"action":"BUY"|"SKIP","confidence":0-100,"reason":"одна короткая фраза"}.',
      user: prompt,
      maxTokens: 400,
    });
    if (!text.ok) {
      return failOpen(text.reason);
    }
    const parsed = parseDecision(text.content);
    if (!parsed) return failOpen('gigachat_parse_failed');
    return { ...parsed, consulted: true };
  }

  async pickTradablePair(ctx: AiPairPickContext): Promise<AiPairDecision> {
    if (!this.enabled()) return failOpenPair('gigachat_disabled');
    if (Date.now() < this.rate.blockedUntil) {
      return failOpenPair('gigachat_rate_limited');
    }
    if (ctx.candidates.length === 0) {
      return failOpenPair('no_candidates');
    }
    const token = await this.ensureToken();
    if (!token) return failOpenPair('gigachat_oauth_failed');

    const prompt = buildPairPrompt(ctx);
    const text = await this.chatJson({
      token,
      system:
        'Ты — крипто-трейдер на споте Bybit. По набору технических метрик ' +
        'выбираешь ОДНУ пару, на которой сейчас наиболее вероятен «откат в ' +
        'восходящем тренде» в ближайшие 1–4 часа, либо отвечаешь SKIP. ' +
        'Отвечаешь СТРОГО валидным JSON без комментариев: ' +
        '{"action":"SELECT"|"SKIP","symbol":"...","confidence":0-100,"reason":"одна короткая фраза"}.',
      user: prompt,
      maxTokens: 300,
    });
    if (!text.ok) return failOpenPair(text.reason);

    const parsed = parsePairDecision(text.content, ctx.candidates);
    if (!parsed) return failOpenPair('gigachat_parse_failed');
    return { ...parsed, consulted: true };
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; reason?: string }> {
    if (!this.enabled()) {
      return { ok: false, latencyMs: 0, reason: 'gigachat_disabled' };
    }
    const t0 = Date.now();
    const token = await this.ensureToken(true);
    if (!token) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        reason: 'gigachat_oauth_failed',
      };
    }
    const res = await this.chatJson({
      token,
      system: 'Отвечай одним словом OK.',
      user: 'ping',
      maxTokens: 10,
    });
    return {
      ok: res.ok,
      latencyMs: Date.now() - t0,
      reason: res.ok ? undefined : res.reason,
    };
  }

  private async chatJson(p: {
    token: string;
    system: string;
    user: string;
    maxTokens: number;
  }): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    const url =
      this.config.get<string>('ai.gigachat.chatUrl') ??
      'https://gigachat.devices.sberbank.ru/api/v1/chat/completions';
    const model = this.config.get<string>('ai.gigachat.model') ?? 'GigaChat-2';
    const body = {
      model,
      temperature: 0.2,
      top_p: 0.1,
      max_tokens: p.maxTokens,
      messages: [
        { role: 'system', content: p.system },
        { role: 'user', content: p.user },
      ],
    };
    try {
      let res = await axios.post(url, body, this.axiosCfg(p.token));
      if (res.status === 401) {
        this.tokenState = null;
        const refreshed = await this.ensureToken(true);
        if (!refreshed)
          return { ok: false, reason: 'gigachat_oauth_failed_after_401' };
        res = await axios.post(url, body, this.axiosCfg(refreshed));
      }
      if (res.status === 429) {
        this.rate.blockedUntil = Date.now() + 15 * 60_000;
        this.log.warn('GigaChat 429 — пауза 15 мин, техничка без AI');
        return { ok: false, reason: 'gigachat_429' };
      }
      if (res.status < 200 || res.status >= 300) {
        this.log.warn(`GigaChat HTTP ${res.status}`);
        return { ok: false, reason: `gigachat_http_${res.status}` };
      }
      const text = extractText(res.data);
      if (!text) return { ok: false, reason: 'gigachat_empty_response' };
      return { ok: true, content: text };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn(`GigaChat error: ${msg}`);
      return { ok: false, reason: 'gigachat_exception' };
    }
  }

  private async ensureToken(force = false): Promise<string | null> {
    if (!force) {
      const t = this.tokenState;
      if (t && t.expiresAt - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
        return t.token;
      }
    }
    if (!this.tokenRefreshPromise) {
      this.tokenRefreshPromise = this.refreshToken().finally(() => {
        this.tokenRefreshPromise = null;
      });
    }
    return this.tokenRefreshPromise;
  }

  private async refreshToken(): Promise<string | null> {
    const url =
      this.config.get<string>('ai.gigachat.oauthUrl') ??
      'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
    const auth = this.config.get<string>('ai.gigachat.auth')?.trim() ?? '';
    const scope =
      this.config.get<string>('ai.gigachat.scope') ?? 'GIGACHAT_API_PERS';
    if (!auth) return null;

    const body = new URLSearchParams({ scope }).toString();
    try {
      const res = await axios.post(url, body, {
        ...this.axiosCfgBase(),
        headers: {
          Authorization: `Basic ${auth}`,
          RqUID: randomUUID(),
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
      });
      if (res.status === 429) {
        this.rate.blockedUntil = Date.now() + 15 * 60_000;
        this.log.warn('GigaChat OAuth 429 — пауза 15 мин');
        return null;
      }
      if (res.status < 200 || res.status >= 300) {
        this.log.warn(`GigaChat OAuth HTTP ${res.status}`);
        return null;
      }
      const data = res.data as {
        access_token?: string;
        expires_at?: number;
      } | null;
      const token = data?.access_token?.trim();
      const expiresAt = Number(data?.expires_at);
      if (!token) {
        this.log.warn('GigaChat OAuth: пустой access_token');
        return null;
      }
      this.tokenState = {
        token,
        expiresAt: Number.isFinite(expiresAt)
          ? expiresAt * 1000
          : Date.now() + 25 * 60_000,
      };
      return token;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn(`GigaChat OAuth error: ${msg}`);
      return null;
    }
  }

  private axiosCfgBase(): AxiosRequestConfig {
    return {
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
      httpsAgent: this.getHttpsAgent(),
    };
  }

  private axiosCfg(token: string): AxiosRequestConfig {
    return {
      ...this.axiosCfgBase(),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        RqUID: randomUUID(),
      },
    };
  }

  private getHttpsAgent(): HttpsAgent {
    if (this.httpsAgent) return this.httpsAgent;
    const caPath = this.config.get<string>('ai.gigachat.caPath')?.trim() ?? '';
    const insecure =
      this.config.get<boolean>('ai.gigachat.insecureTls') ?? false;
    if (caPath) {
      try {
        const ca = readFileSync(caPath);
        this.httpsAgent = new HttpsAgent({ ca, keepAlive: true });
        return this.httpsAgent;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.log.warn(
          `GigaChat: не удалось прочитать CA ${caPath}: ${msg}` +
            (insecure ? ' — insecure TLS' : ''),
        );
      }
    }
    this.httpsAgent = new HttpsAgent({
      keepAlive: true,
      rejectUnauthorized: !insecure,
    });
    return this.httpsAgent;
  }

  private buildCacheKey(ctx: AiEntryContext): string {
    const last1h = ctx.recentCloses1h[ctx.recentCloses1h.length - 1] ?? 0;
    const payload = [
      ctx.symbol,
      round(ctx.markPrice, 2),
      round(last1h, 2),
      round(ctx.ema20, 2),
      round(ctx.ema50, 2),
      round(ctx.ema50_4h, 2),
      round(ctx.rsi14, 1),
      round(ctx.adx14, 1),
      round(ctx.atr14, 3),
      round(ctx.score, 0),
      round(ctx.pullbackDepthAtr, 2),
    ].join('|');
    return createHash('sha1').update(payload).digest('hex');
  }
}

function failOpen(reason: string): AiDecision {
  return { action: null, confidence: null, reason, consulted: false };
}

function round(n: number, fd: number): string {
  return Number.isFinite(n) ? n.toFixed(fd) : 'NaN';
}

function buildPrompt(ctx: AiEntryContext): string {
  const fmtArr = (arr: number[]) =>
    arr.length === 0 ? '—' : arr.map((n) => n.toFixed(2)).join(',');
  const atrPctStr =
    typeof ctx.atrPercent === 'number' && Number.isFinite(ctx.atrPercent)
      ? `${ctx.atrPercent.toFixed(2)}%`
      : '—';
  const slopeDirection = ctx.ema50Slope4h >= 0 ? 'растёт' : 'падает';
  const rsiDir = !Number.isFinite(ctx.rsi14Prev)
    ? 'нет данных'
    : ctx.rsi14 > ctx.rsi14Prev
      ? 'растёт'
      : ctx.rsi14 < ctx.rsi14Prev
        ? 'падает'
        : 'без изменений';
  const trendLabel = ctx.trend4hUp ? 'вверх' : 'вниз/боковик';
  const rsiPrevStr = Number.isFinite(ctx.rsi14Prev)
    ? ctx.rsi14Prev.toFixed(1)
    : '—';
  return [
    `Техническая стратегия «откат в восходящем тренде» предложила вход LONG по ${ctx.symbol}.`,
    'Твоя задача — пройти по чеклисту риск-флагов и решить: BUY или SKIP.',
    'Рассуждай по шагам про себя, затем выдай ИТОГ строго JSON одной строкой.',
    '',
    'КОНТЕКСТ (4h):',
    `- Тренд: ${trendLabel}, EMA50(4h) ${slopeDirection} (Δ=${ctx.ema50Slope4h.toFixed(3)}).`,
    `- EMA20(4h)/EMA50(4h): ${ctx.ema20_4h.toFixed(2)} / ${ctx.ema50_4h.toFixed(2)}.`,
    '',
    'СЕТАП (1h):',
    `- Тип: откат к EMA20, глубина отката ≈ ${ctx.pullbackDepthAtr.toFixed(2)} ATR.`,
    `- Цена: ${ctx.markPrice.toFixed(2)}.`,
    `- EMA20/50/200 (1h): ${ctx.ema20.toFixed(2)} / ${ctx.ema50.toFixed(2)} / ${ctx.ema200.toFixed(2)}.`,
    `- RSI14: ${ctx.rsi14.toFixed(1)} (динамика: ${rsiDir}, prev=${rsiPrevStr}).`,
    `- ADX14: ${ctx.adx14.toFixed(1)} | ATR14: ${ctx.atr14.toFixed(3)} (${atrPctStr}).`,
    `- План: SL −${ctx.slPercent.toFixed(2)}%, TP1 +${ctx.tp1Percent.toFixed(2)}%, TP2 +${ctx.tp2Percent.toFixed(2)}%.`,
    `- Скор техстратегии: ${ctx.score.toFixed(0)}/100.`,
    `- 20 закрытий 1h: ${fmtArr(ctx.recentCloses1h)}.`,
    `- 10 закрытий 4h: ${fmtArr(ctx.recentCloses4h)}.`,
    '',
    'ЧЕКЛИСТ РИСК-ФЛАГОВ (каждое «да» — аргумент за SKIP):',
    '1. Падающий нож: 4h-аптренд формально есть, но последние 1h/4h свечи резко красные, откат не завершён?',
    '2. Истощение тренда: RSI(1h) > 65, длинная серия зелёных свечей без отката, верх диапазона?',
    '3. Контртренд: 4h-EMA50 еле растёт или разворачивается; последняя 4h-свеча против тренда?',
    '4. Перекупленность: вход не «на откате», а на локальном максимуме (mark значительно выше EMA20)?',
    '5. Слабая структура: ATR%, объём, ADX низкие; движение может заглохнуть, TP не достигнется?',
    '',
    'ПРАВИЛО:',
    '- Ни одного флага, чистый откат с разворотом RSI вверх в здоровом 4h-аптренде → BUY, confidence 60-90.',
    '- Один или несколько серьёзных флагов → SKIP. confidence — твоя уверенность в направлении.',
    '',
    'Итог СТРОГО валидный JSON без комментариев:',
    '{"action":"BUY"|"SKIP","confidence":0-100,"reason":"одна короткая фраза"}',
  ].join('\n');
}

function extractText(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = d.choices?.[0]?.message?.content?.trim() ?? '';
  return text.length > 0 ? text : null;
}

function failOpenPair(reason: string): AiPairDecision {
  return {
    action: null,
    symbol: null,
    confidence: null,
    reason,
    consulted: false,
  };
}

function buildPairPrompt(ctx: AiPairPickContext): string {
  const rows = ctx.candidates
    .map((c, i) => {
      return [
        `${i + 1}. ${c.symbol}`,
        `price=${c.lastPrice}`,
        `chg24h=${c.priceChangePct24h.toFixed(2)}%`,
        `volUSDT=${Math.round(c.quoteVolume24h).toLocaleString('en-US')}`,
        `ATR%=${c.atrPercent1h.toFixed(2)}`,
        `ADX1h=${c.adx14_1h.toFixed(1)}`,
        `ADX4h=${c.adx14_4h.toFixed(1)}`,
        `RSI1h=${c.rsi14_1h.toFixed(1)}`,
      ].join(' | ');
    })
    .join('\n');

  return [
    `Текущая активная пара: ${ctx.activeSymbol}.`,
    `Сетап не складывается подряд ${ctx.consecutiveSkips} тиков, последняя причина: ${ctx.lastSkipReason}.`,
    'Ниже — отобранные USDT-пары спота Bybit с метриками 1h/4h (топ по обороту и техфильтрам).',
    'Выбери ОДНУ, на которой сейчас наиболее вероятен «откат в восходящем тренде» в ближайшие 1–4 часа,',
    'или верни SKIP, если ни одна не выглядит надёжно.',
    '',
    'КАНДИДАТЫ:',
    rows,
    '',
    'КРИТЕРИИ:',
    '- Здоровый тренд: ADX4h ≥ 20, цена 24ч не падает резко.',
    '- Возможен откат: RSI(1h) в диапазоне 40–60.',
    '- Достаточная волатильность: ATR% ∈ [0.5, 4].',
    '- Достаточная ликвидность по объёму (выбирай из топа списка).',
    '- Если все слабые — лучше SKIP, чем взять плохую.',
    '',
    'symbol должен быть СТРОГО одним из перечисленных. Итог СТРОГО валидный JSON одной строкой:',
    '{"action":"SELECT"|"SKIP","symbol":"...","confidence":0-100,"reason":"одна короткая фраза"}',
  ].join('\n');
}

function parsePairDecision(
  text: string,
  allowed: AiPairCandidateBrief[],
): Omit<AiPairDecision, 'consulted'> | null {
  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) return null;
  const slice = text.slice(jsonStart, jsonEnd + 1);
  let obj: unknown;
  try {
    obj = JSON.parse(slice);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as {
    action?: unknown;
    symbol?: unknown;
    confidence?: unknown;
    reason?: unknown;
  };
  const action = o.action === 'SELECT' || o.action === 'SKIP' ? o.action : null;
  if (!action) return null;
  const rawConf = typeof o.confidence === 'number' ? o.confidence : NaN;
  const confidence = Number.isFinite(rawConf)
    ? Math.max(0, Math.min(100, rawConf))
    : null;
  const reason =
    typeof o.reason === 'string' && o.reason.trim().length > 0
      ? o.reason.trim().slice(0, 200)
      : 'no reason';

  let symbol: string | null = null;
  if (action === 'SELECT') {
    const raw =
      typeof o.symbol === 'string' ? o.symbol.trim().toUpperCase() : '';
    if (!raw) return null;
    const found = allowed.find((c) => c.symbol.toUpperCase() === raw);
    if (!found) return null;
    symbol = found.symbol;
  }
  return { action, symbol, confidence, reason };
}

function parseDecision(text: string): Omit<AiDecision, 'consulted'> | null {
  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) return null;
  const slice = text.slice(jsonStart, jsonEnd + 1);
  let obj: unknown;
  try {
    obj = JSON.parse(slice);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as {
    action?: unknown;
    confidence?: unknown;
    reason?: unknown;
  };
  const action = o.action === 'BUY' || o.action === 'SKIP' ? o.action : null;
  const rawConf = typeof o.confidence === 'number' ? o.confidence : NaN;
  const confidence = Number.isFinite(rawConf)
    ? Math.max(0, Math.min(100, rawConf))
    : null;
  const reason =
    typeof o.reason === 'string' && o.reason.trim().length > 0
      ? o.reason.trim().slice(0, 200)
      : 'no reason';
  if (!action || confidence == null) return null;
  return { action, confidence, reason };
}
