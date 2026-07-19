import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service';
import { MexcPublicService } from '../mexc/mexc-public.service';
import { MexcSpotService } from '../mexc/mexc-spot.service';
import { RedisService } from '../redis/redis.service';
import {
  parseBinanceKline,
  type KlineCandle,
} from '../market/market-stats.util';
import { adxLast, atrLast, ema, emaLast } from './ta.service';

const UNIVERSE_CACHE_KEY = 'scanner:universe:v1';
/** Возраст листинга меняется раз в сутки — чаще спрашивать биржу незачем. */
const AGE_CACHE_PREFIX = 'scanner:age:v1:';
const AGE_CACHE_TTL_SEC = 86_400;

/**
 * Стейбл- и пег-пары исключаем явно: огромный оборот затаскивает их в топ вселенной,
 * а торговать пег 1:1 (в т.ч. к золоту) бессмысленно — фильтр «not_rising» отсеивал
 * их лишь случайно (§2.3). Список статический — новые стейблы/пеги добавляются
 * релизом; для пополнения без релиза см. SCANNER_EXTRA_BLACKLIST в .env.
 */
const STABLE_PAIR_BLACKLIST = new Set([
  'USDCUSDT',
  'FDUSDUSDT',
  'DAIUSDT',
  'TUSDUSDT',
  'USDEUSDT',
  'USDDUSDT',
  'PYUSDUSDT',
  'EURUSDT',
  // Пег к золоту — торгуется как commodity, а не как крипто-моментум.
  'XAUTUSDT',
  'PAXGUSDT',
]);

export interface CandidateRank {
  symbol: string;
  score: number;
  returnPct: number;
  atrPercent: number;
  adx: number;
}

/** «Горб» доходности: максимум баллов за умеренный импульс (%). */
const RETURN_SWEET_SPOT_LO_PCT = 2;
const RETURN_SWEET_SPOT_HI_PCT = 6;
const RETURN_SCORE_MAX = 40;
/** Потолок доходности для спада баллов, когда дисквалификация B1 выключена. */
const RETURN_FADE_FALLBACK_PCT = 10;

/**
 * B2: вклад доходности в ранг — горб, а не монотонный рост. Раньше чем больше
 * уехало — тем выше ранг, то есть сканер буквально предлагал вчерашний памп.
 * Теперь максимум — за умеренный импульс (2–6%), дальше баллы убывают до нуля
 * к порогу дисквалификации.
 */
export function returnScore(returnPct: number, maxReturnPct: number): number {
  if (!Number.isFinite(returnPct) || returnPct <= 0) return 0;
  const fadeTo =
    maxReturnPct > RETURN_SWEET_SPOT_HI_PCT
      ? maxReturnPct
      : RETURN_FADE_FALLBACK_PCT;
  if (returnPct < RETURN_SWEET_SPOT_LO_PCT) {
    return clampRound(
      (returnPct / RETURN_SWEET_SPOT_LO_PCT) * RETURN_SCORE_MAX,
      0,
      RETURN_SCORE_MAX,
    );
  }
  if (returnPct <= RETURN_SWEET_SPOT_HI_PCT) return RETURN_SCORE_MAX;
  const fadeSpan = fadeTo - RETURN_SWEET_SPOT_HI_PCT;
  if (fadeSpan <= 0) return 0;
  const decayed =
    RETURN_SCORE_MAX * (1 - (returnPct - RETURN_SWEET_SPOT_HI_PCT) / fadeSpan);
  return clampRound(decayed, 0, RETURN_SCORE_MAX);
}

export interface MomentumInput {
  candles: KlineCandle[];
  lookback: number;
  slopeLookback: number;
  minAtrPercent: number;
  adxFloor: number;
  /** Мин. число 1h-свечей для оценки (≈ возраст листинга). По умолчанию 55 (§2.3). */
  minCandlesRequired?: number;
  /** B1: потолок доходности за окно (%) — выше парабола, отсев. 0 = выкл. */
  maxReturnPct?: number;
  /** B1: потолок ATR% — выше стоп всё равно не влезет в MAX_SL_PERCENT. 0 = выкл. */
  maxAtrPercent?: number;
}

export interface MomentumRank {
  ok: boolean;
  score: number;
  breakdown: Record<string, number>;
  returnPct: number;
  atrPercent: number;
  adx: number;
  reason?: string;
}

function clampRound(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Ранжирование «идёт в рост» по 1h-свечам (чистая математика, без AI):
 * доходность за N баров + наклон EMA50 + ADX + всплеск объёма.
 * Жёсткие фильтры (ok=false): мало истории, доходность ≤ 0, ADX ниже floor,
 * волатильность ниже минимума, а также (B1) параболическая доходность и ATR%
 * выше потолка. Это грубый отбор — тонкий гейт делает
 * RegimeService.evaluateBuySetup + AI-подтверждение.
 */
export function computeMomentumRank(i: MomentumInput): MomentumRank {
  const breakdown: Record<string, number> = {};
  const need = Math.max(i.minCandlesRequired ?? 55, i.lookback + 2);
  if (i.candles.length < need) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct: 0,
      atrPercent: 0,
      adx: 0,
      reason: 'insufficient_history',
    };
  }

  const closes = i.candles.map((c) => c.close);
  const lastClose = closes[closes.length - 1];
  const past = closes[closes.length - 1 - i.lookback];
  const returnPct = past > 0 ? (lastClose / past - 1) * 100 : 0;

  const ema50Arr = ema(closes, 50);
  const ema50 = ema50Arr[ema50Arr.length - 1];
  const slopeIdx = Math.max(
    0,
    ema50Arr.length - 1 - Math.max(1, i.slopeLookback),
  );
  const ema50Back = ema50Arr[slopeIdx] ?? ema50;
  const slopePct = ema50Back > 0 ? ((ema50 - ema50Back) / ema50Back) * 100 : 0;

  const ema20 = emaLast(closes, 20);
  const adx = adxLast(i.candles, 14);
  const atr = atrLast(i.candles, 14);
  const atrPercent =
    lastClose > 0 && Number.isFinite(atr) ? (atr / lastClose) * 100 : 0;

  // Всплеск объёма: последний бар против среднего за 20 (без текущего).
  const volWindow = i.candles.slice(-21, -1);
  const vols = volWindow
    .map((c) => c.volume ?? 0)
    .filter((v) => Number.isFinite(v) && v >= 0);
  const avgVol =
    vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
  const lastVol = i.candles[i.candles.length - 1]?.volume ?? 0;
  const volTrend = avgVol > 0 ? lastVol / avgVol : 1;

  // Жёсткие фильтры отсева.
  if (!(returnPct > 0)) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct,
      atrPercent,
      adx,
      reason: 'not_rising',
    };
  }
  if (adx < i.adxFloor) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct,
      atrPercent,
      adx,
      reason: 'weak_trend',
    };
  }
  if (atrPercent < i.minAtrPercent) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct,
      atrPercent,
      adx,
      reason: 'low_volatility',
    };
  }
  // B1: параболические кандидаты выбывают до regime-оценки — иначе заведомо
  // непроходной памп занимает слот оценки каждый скан.
  const maxReturnPct = i.maxReturnPct ?? 0;
  if (maxReturnPct > 0 && returnPct > maxReturnPct) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct,
      atrPercent,
      adx,
      reason: 'parabolic_return',
    };
  }
  const maxAtrPercent = i.maxAtrPercent ?? 0;
  if (maxAtrPercent > 0 && atrPercent > maxAtrPercent) {
    return {
      ok: false,
      score: 0,
      breakdown,
      returnPct,
      atrPercent,
      adx,
      reason: 'atr_too_high',
    };
  }

  breakdown.momentum = returnScore(returnPct, maxReturnPct);
  breakdown.slope = clampRound(slopePct * 8, 0, 20);
  breakdown.adx = adx >= 30 ? 20 : adx >= 20 ? 14 : adx >= 15 ? 8 : 0;
  breakdown.volume = volTrend >= 1.3 ? 10 : volTrend >= 1.0 ? 6 : 0;
  breakdown.emaStack =
    lastClose > ema20 && ema20 > ema50 ? 10 : lastClose > ema20 ? 5 : 0;

  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
  return { ok: true, score, breakdown, returnPct, atrPercent, adx };
}

/**
 * Сканер вселенной: выбирает топ-N *USDT пар по обороту 24ч и ранжирует их
 * по моментуму. Возвращает отсортированный список кандидатов «идёт в рост».
 */
@Injectable()
export class SymbolScannerService {
  private readonly log = new Logger(SymbolScannerService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly spot: MexcSpotService,
    private readonly publicApi: MexcPublicService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
  ) {}

  private cfg(key: string, fallback: number): number {
    const v = this.config.get<number>(key);
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  enabled(): boolean {
    return this.config.get<boolean>('scanner.enabled') === true;
  }

  /** Топ-N символов по обороту 24ч (с кэшем в Redis). */
  async getUniverseSymbols(): Promise<string[]> {
    const cached = await this.redis.getJson<string[]>(UNIVERSE_CACHE_KEY);
    if (cached && cached.length > 0) return cached;

    const universeSize = this.cfg('scanner.universeSize', 30);
    const minQuoteVol = this.cfg('scanner.minQuoteVolume24h', 0);
    const ttl = this.cfg('scanner.cacheTtlSec', 300);

    const res = await this.spot.getUsdtSpotUniverse();
    if (!res.ok) {
      this.log.warn(`universe fetch failed: ${res.error}`);
      return [];
    }
    // Дополнение к статическому блэклисту без релиза (§2.3): SCANNER_EXTRA_BLACKLIST
    // в .env, через запятую (напр. новый стейбл/пег до попадания в код).
    const extraBlacklist = (
      this.config.get<string>('scanner.extraBlacklist') ?? ''
    )
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const symbols = res.tickers
      .filter((t) => !STABLE_PAIR_BLACKLIST.has(t.symbol))
      .filter((t) => !extraBlacklist.includes(t.symbol))
      .filter((t) => t.quoteVolume >= minQuoteVol)
      .sort((a, b) => b.quoteVolume - a.quoteVolume)
      .slice(0, universeSize)
      .map((t) => t.symbol);

    if (symbols.length > 0) {
      await this.redis.setJson(UNIVERSE_CACHE_KEY, symbols, ttl);
    }
    return symbols;
  }

  /**
   * B4: возраст листинга в сутках через число доступных 1d-свечей. Биржа отдаёт
   * не больше, чем есть истории, поэтому длина ответа и есть возраст (значение
   * насыщается на limit — для сравнения с порогом этого достаточно).
   * null — историю получить не удалось: отсев не применяем (fail-open), символ
   * всё равно отвалится на следующем шаге по klines_fetch_failed.
   */
  private async symbolAgeDays(
    symbol: string,
    minDays: number,
  ): Promise<number | null> {
    const key = `${AGE_CACHE_PREFIX}${symbol}`;
    const cached = await this.redis.getJson<number>(key);
    if (typeof cached === 'number') return cached;
    const limit = Math.min(1000, Math.max(1, Math.ceil(minDays) + 1));
    const kl = await this.publicApi.getKlines({
      symbol,
      interval: '1d',
      limit,
    });
    if (!kl.ok) return null;
    const days = kl.data.length;
    await this.redis.setJson(key, days, AGE_CACHE_TTL_SEC);
    return days;
  }

  /**
   * Ранжированные кандидаты (исключая символы в cooldown), лучшие — первыми.
   * Тянет 1h-свечи не более чем по scanner.maxSymbolsPerScan символам.
   */
  async rankCandidates(
    exclude: Set<string> = new Set(),
  ): Promise<CandidateRank[]> {
    const maxScan = this.cfg('scanner.maxSymbolsPerScan', 20);
    const minScore = this.cfg('scanner.candidateMinScore', 35);
    const lookback = this.cfg('scanner.momentumLookback', 24);
    const slopeLookback = this.cfg('strategy.ema50Slope4hLookback', 6);
    const minAtrPercent = this.cfg('strategy.minAtrPercent', 0.4);
    const adxFloor = this.cfg('strategy.adxMin', 14);
    const klinesLimit = this.cfg('scanner.klinesLimit', 120);
    const maxReturnPct = this.cfg('scanner.maxReturnPct', 10);
    const maxAtrPercent = this.cfg('scanner.maxAtrPercent', 4);
    const minSymbolAgeDays = this.cfg('scanner.minSymbolAgeDays', 30);

    const minCandlesRequired = this.cfg('scanner.minCandlesRequired', 55);
    const universe = (await this.getUniverseSymbols())
      .filter((s) => !exclude.has(s))
      .slice(0, maxScan);
    if (universe.length === 0) return [];

    const ranked: CandidateRank[] = [];
    // Полный след скана — не только победители: без причин отказа отклонённых
    // кандидатов нельзя офлайн проверить, где реально проходит порог score.
    const considered: Array<{
      symbol: string;
      qualified: boolean;
      score: number;
      returnPct?: number;
      atrPercent?: number;
      adx?: number;
      reason?: string;
    }> = [];
    for (const symbol of universe) {
      // B4: у свежих листингов нет истории для EMA200/4h-тренда, а волатильность
      // нестационарна — 55 часовых свечей (≈2.5 суток) как прокси не хватало.
      if (minSymbolAgeDays > 0) {
        const ageDays = await this.symbolAgeDays(symbol, minSymbolAgeDays);
        if (ageDays != null && ageDays < minSymbolAgeDays) {
          considered.push({
            symbol,
            qualified: false,
            score: 0,
            reason: 'symbol_too_young',
          });
          continue;
        }
      }
      const kl = await this.publicApi.getKlines({
        symbol,
        interval: '1h',
        limit: klinesLimit,
      });
      if (!kl.ok) {
        considered.push({
          symbol,
          qualified: false,
          score: 0,
          reason: 'klines_fetch_failed',
        });
        continue;
      }
      const candles = kl.data
        .map(parseBinanceKline)
        .filter((c): c is KlineCandle => c != null);
      const rank = computeMomentumRank({
        candles,
        lookback,
        slopeLookback,
        minAtrPercent,
        adxFloor,
        minCandlesRequired,
        maxReturnPct,
        maxAtrPercent,
      });
      const qualified = rank.ok && rank.score >= minScore;
      considered.push({
        symbol,
        qualified,
        score: rank.score,
        returnPct: rank.returnPct,
        atrPercent: rank.atrPercent,
        adx: rank.adx,
        reason: !rank.ok
          ? rank.reason
          : rank.score < minScore
            ? 'below_min_score'
            : undefined,
      });
      if (qualified) {
        ranked.push({
          symbol,
          score: rank.score,
          returnPct: rank.returnPct,
          atrPercent: rank.atrPercent,
          adx: rank.adx,
        });
      }
    }

    await this.audit.log('info', 'scanner_candidates_ranked', {
      universeSize: universe.length,
      minScore,
      qualified: ranked.length,
      considered: considered.sort((a, b) => b.score - a.score),
    });

    return ranked.sort((a, b) => b.score - a.score);
  }
}
