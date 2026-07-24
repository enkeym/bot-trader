import { RegimeService } from '../src/strategy/regime.service';
import type { KlineCandle } from '../src/market/market-stats.util';
import {
  effectiveTakeProfitPercent,
} from '../src/mexc/spot-roundtrip.util';
import { fetchHistory } from './mexc-history';
import { makeConfigService, STRATEGY, SYMBOLS } from './bt-config';

/**
 * Оффлайн-бэктест боевой стратегии «откат в тренде».
 *
 * ВХОД: переиспользуется РЕАЛЬНЫЙ RegimeService.evaluateBuySetup (тот же код, что
 * в проде) — ему подсовывается fake publicApi.getKlines, отдающий исторический
 * срез до момента решения. Индикаторы (ema/adx/atr/rsi) — тоже прод-код.
 *
 * ВЫХОД: геометрия портирована буква-в-букву из manageOpenPosition (порядок
 * приоритетов stop_loss→emergency→trailing→TP2→TP1→time_stop→giveback→трейл),
 * с теми же чистыми предикатами и конфигом .env.
 *
 * СОЗНАТЕЛЬНЫЕ УПРОЩЕНИЯ (влияют на счётчик сделок, НЕ на edge одной сделки):
 *  • AI-фильтр DeepSeek НЕ моделируется — он только режет часть входов; бэктест
 *    меряет «потолок» механической стратегии. Если он в минусе, ИИ не спасёт.
 *  • Сканер (top-N по обороту) и лимит 2 позиций/кулдауны не моделируются —
 *    каждый символ гоняется независимо. Меряем edge правил, не отбор символов.
 *  • Вход по close сигнальной свечи, стоп/тейк исполняются РОВНО на уровне
 *    (без гэп-проскальзывания). Комиссия 2×taker за роундтрип.
 */

const FEE = STRATEGY.spotTakerFeePercent / 100;
const DAYS = Number(process.env.BT_DAYS ?? 180);

type ExitKind =
  | 'stop_loss'
  | 'emergency_drawdown'
  | 'trailing_stop'
  | 'take_profit'
  | 'take_profit_partial_then_stop'
  | 'time_stop'
  | 'giveback'
  | 'open_end';

interface Trade {
  symbol: string;
  entryTime: number;
  entryPrice: number;
  atr: number;
  slPrice: number;
  score: number;
  exitKind: ExitKind;
  holdHours: number;
  netReturnPct: number; // % на нотионал после комиссий
  rNet: number; // в единицах начального риска (1R)
  mfeR: number; // макс благоприятный ход (R) до выхода
  maeR: number; // макс неблагоприятный ход (R)
  tp1Hit: boolean;
}

function rawOf(c: KlineCandle): unknown[] {
  return [c.openTime, c.open, c.high, c.low, c.close, c.volume ?? 0];
}

/** RegimeService дергает getKlines(symbol,'1h'|'4h',limit); отдаём срез до cursor. */
function makePublicApi(
  c1h: KlineCandle[],
  c4h: KlineCandle[],
  cursorRef: { t: number },
) {
  const getKlines = (params: {
    symbol: string;
    interval: string;
    limit: number;
  }): Promise<{ ok: true; data: unknown[][] } | { ok: false; error: string }> => {
    const cursor = cursorRef.t;
    if (params.interval === '4h') {
      // только ПОЛНОСТЬЮ закрытые 4h-свечи на момент решения — без lookahead.
      const closed = c4h.filter((c) => c.openTime + 4 * 3_600_000 <= cursor + 3_600_000);
      const slice = closed.slice(-params.limit).map(rawOf);
      return Promise.resolve({ ok: true, data: slice });
    }
    const closed = c1h.filter((c) => c.openTime <= cursor);
    const slice = closed.slice(-params.limit).map(rawOf);
    return Promise.resolve({ ok: true, data: slice });
  };
  return { getKlines } as unknown as ConstructorParameters<
    typeof RegimeService
  >[1];
}

interface OpenPos {
  entryIdx: number;
  entryPrice: number;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  atr: number;
  score: number;
  initialStopDist: number;
  peakMark: number;
  trailStop: number;
  tp1Done: boolean;
  bookedReturn: number; // сумма frac×(exitP/entry−1) по закрытым долям
  remaining: number; // непроданная доля
  mfeR: number;
  maeR: number;
}

/** Порт manageOpenPosition: одна свеча j над открытой позицией. */
function stepExit(
  pos: OpenPos,
  bar: KlineCandle,
  ageHours: number,
): { closed: false } | { closed: true; kind: ExitKind; exitPrice: number } {
  const entry = pos.entryPrice;
  pos.peakMark = Math.max(pos.peakMark, bar.high);
  pos.mfeR = Math.max(pos.mfeR, (bar.high - entry) / pos.initialStopDist);
  pos.maeR = Math.min(pos.maeR, (bar.low - entry) / pos.initialStopDist);

  const slPct = ((entry - pos.slPrice) / entry) * 100;
  const tp1PctCfg = ((pos.tp1Price - entry) / entry) * 100;
  const tp2PctCfg = ((pos.tp2Price - entry) / entry) * 100;
  const effTp1 = effectiveTakeProfitPercent({
    configuredPercent: tp1PctCfg,
    minPercent: STRATEGY.minNetTpPercent,
    assumedRoundtripFeePercent: 2 * STRATEGY.spotTakerFeePercent,
  });
  const effTp2 = effectiveTakeProfitPercent({
    configuredPercent: tp2PctCfg,
    minPercent: STRATEGY.minNetTpPercent,
    assumedRoundtripFeePercent: 2 * STRATEGY.spotTakerFeePercent,
  });
  const tp1Threshold = entry * (1 + effTp1 / 100);
  const tp2Threshold = entry * (1 + effTp2 / 100);

  const trailDistAfterTp1Pct =
    (pos.initialStopDist * STRATEGY.trailDistMultAfterTp1) / entry * 100;
  const emergencyPct =
    STRATEGY.emergencyFloorPct > 0
      ? Math.max(STRATEGY.emergencyFloorPct, 1.3 * trailDistAfterTp1Pct)
      : 0;
  const emergencyThreshold = pos.peakMark * (1 - emergencyPct / 100);

  // Приоритет как в проде: даунсайд по low, TP по high.
  if (slPct > 0 && bar.low <= pos.slPrice) {
    return { closed: true, kind: bookFinal(pos, pos.slPrice, 'stop_loss'), exitPrice: pos.slPrice };
  }
  if (emergencyPct > 0 && bar.low <= emergencyThreshold) {
    return { closed: true, kind: bookFinal(pos, emergencyThreshold, 'emergency_drawdown'), exitPrice: emergencyThreshold };
  }
  if (pos.trailStop > 0 && bar.low <= pos.trailStop) {
    return { closed: true, kind: bookFinal(pos, pos.trailStop, 'trailing_stop'), exitPrice: pos.trailStop };
  }
  if (effTp2 > 0 && bar.high >= tp2Threshold) {
    return { closed: true, kind: bookFinal(pos, tp2Threshold, 'take_profit'), exitPrice: tp2Threshold };
  }
  if (!pos.tp1Done && effTp1 > 0 && bar.high >= tp1Threshold) {
    // Частичная фиксация доли, позиция остаётся открытой на остаток.
    pos.bookedReturn += STRATEGY.tp1SellFraction * (tp1Threshold / entry - 1);
    pos.remaining -= STRATEGY.tp1SellFraction;
    pos.tp1Done = true;
    // не выходим — остаток ведём дальше
  }

  // Слабые механические выходы — только на «неразогнанной» позиции.
  if (!pos.tp1Done && pos.trailStop === 0) {
    if (STRATEGY.timeStopHours > 0 && ageHours >= STRATEGY.timeStopHours) {
      return { closed: true, kind: bookFinal(pos, bar.close, 'time_stop'), exitPrice: bar.close };
    }
    const peakProfitR = (pos.peakMark - entry) / pos.initialStopDist;
    if (
      STRATEGY.givebackEnabled &&
      STRATEGY.givebackActivationR > 0 &&
      peakProfitR >= STRATEGY.givebackActivationR &&
      bar.close <= entry
    ) {
      return { closed: true, kind: bookFinal(pos, bar.close, 'giveback'), exitPrice: bar.close };
    }
  }

  // Обновление трейлинга (как в hold-ветке прода).
  const baseRiskDist = pos.initialStopDist;
  const trailDist =
    baseRiskDist *
    (pos.tp1Done ? STRATEGY.trailDistMultAfterTp1 : STRATEGY.trailDistMultBeforeTp1);
  const activationAbs = baseRiskDist * STRATEGY.atrTrailActivationMult;
  const profitAbs = bar.close - entry;
  if (profitAbs >= activationAbs && trailDist > 0) {
    pos.trailStop = Math.max(pos.trailStop, bar.close - trailDist, pos.slPrice);
  }
  return { closed: false };
}

/** Закрывает остаток позиции по exitPrice, возвращает финальный kind. */
function bookFinal(pos: OpenPos, exitPrice: number, kind: ExitKind): ExitKind {
  pos.bookedReturn += pos.remaining * (exitPrice / pos.entryPrice - 1);
  pos.remaining = 0;
  if (kind === 'stop_loss' && pos.tp1Done) return 'take_profit_partial_then_stop';
  return kind;
}

async function backtestSymbol(
  symbol: string,
  regime: RegimeService,
  cursorRef: { t: number },
  c1h: KlineCandle[],
): Promise<Trade[]> {
  const trades: Trade[] = [];
  const warmup = 300;
  let i = warmup;
  while (i < c1h.length - 1) {
    cursorRef.t = c1h[i].openTime;
    const r = await regime.evaluateBuySetup(symbol);
    if (!r.ok) {
      i += 1;
      continue;
    }
    const entry = c1h[i].close;
    const pos: OpenPos = {
      entryIdx: i,
      entryPrice: entry,
      slPrice: r.slPrice,
      tp1Price: r.tp1Price,
      tp2Price: r.tp2Price,
      atr: r.atr,
      score: r.score,
      initialStopDist: entry - r.slPrice,
      peakMark: entry,
      trailStop: 0,
      tp1Done: false,
      bookedReturn: 0,
      remaining: 1,
      mfeR: 0,
      maeR: 0,
    };
    let exitKind: ExitKind = 'open_end';
    let exitIdx = c1h.length - 1;
    for (let j = i + 1; j < c1h.length; j += 1) {
      const res = stepExit(pos, c1h[j], j - i);
      if (res.closed) {
        exitKind = res.kind;
        exitIdx = j;
        break;
      }
    }
    if (pos.remaining > 0) {
      // дошли до конца данных — закрываем по последнему close
      pos.bookedReturn += pos.remaining * (c1h[exitIdx].close / entry - 1);
      pos.remaining = 0;
    }
    const netReturn = pos.bookedReturn - 2 * FEE; // buy+sell taker
    const riskFrac = (entry - pos.slPrice) / entry;
    trades.push({
      symbol,
      entryTime: c1h[i].openTime,
      entryPrice: entry,
      atr: pos.atr,
      slPrice: pos.slPrice,
      score: pos.score,
      exitKind,
      holdHours: exitIdx - i,
      netReturnPct: netReturn * 100,
      rNet: riskFrac > 0 ? netReturn / riskFrac : 0,
      mfeR: pos.mfeR,
      maeR: pos.maeR,
      tp1Hit: pos.tp1Done,
    });
    i = exitIdx + 1; // не входим повторно, пока позиция «держалась»
  }
  return trades;
}

function pct(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function report(trades: Trade[]): void {
  if (trades.length === 0) {
    console.log('\nНи одной сделки — гейты не пропустили ни один вход.');
    return;
  }
  const wins = trades.filter((t) => t.netReturnPct > 0);
  const losses = trades.filter((t) => t.netReturnPct <= 0);
  const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
  const avg = (a: number[]) => (a.length ? sum(a) / a.length : 0);
  const grossWin = sum(wins.map((t) => t.netReturnPct));
  const grossLoss = Math.abs(sum(losses.map((t) => t.netReturnPct)));

  // Эквити при риске 0.5% на сделку (−1R = −0.5% банка).
  let equity = 1;
  let peak = 1;
  let maxDd = 0;
  for (const t of trades) {
    equity *= 1 + 0.005 * t.rNet;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, (peak - equity) / peak);
  }

  console.log('\n' + '='.repeat(64));
  console.log('РЕЗУЛЬТАТ БЭКТЕСТА (механическая стратегия, без AI-фильтра)');
  console.log('='.repeat(64));
  console.log(`Сделок:            ${trades.length}`);
  console.log(
    `Винрейт:           ${((wins.length / trades.length) * 100).toFixed(1)}%  (${wins.length}W / ${losses.length}L)`,
  );
  console.log(`Средний профит:    ${pct(avg(wins.map((t) => t.netReturnPct)))}  (${avg(wins.map((t) => t.rNet)).toFixed(2)}R)`);
  console.log(`Средний убыток:    ${pct(avg(losses.map((t) => t.netReturnPct)))}  (${avg(losses.map((t) => t.rNet)).toFixed(2)}R)`);
  console.log(`Ожидание/сделку:   ${pct(avg(trades.map((t) => t.netReturnPct)))}  (${avg(trades.map((t) => t.rNet)).toFixed(3)}R)`);
  console.log(`Profit factor:     ${grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : '∞'}`);
  console.log(`Итог эквити:       ${pct((equity - 1) * 100)}  (риск 0.5%/сделку)`);
  console.log(`Макс. просадка:    ${(maxDd * 100).toFixed(1)}%`);
  console.log(`Средн. удержание:  ${avg(trades.map((t) => t.holdHours)).toFixed(1)} ч`);
  console.log(`Средн. MFE:        ${avg(trades.map((t) => t.mfeR)).toFixed(2)}R  (макс ход в плюс до выхода)`);
  console.log(`Средн. MAE:        ${avg(trades.map((t) => t.maeR)).toFixed(2)}R  (макс ход в минус)`);
  const reachedTp1 = trades.filter((t) => t.tp1Hit).length;
  const reached1R = trades.filter((t) => t.mfeR >= 1).length;
  console.log(`Дошли до TP1:      ${((reachedTp1 / trades.length) * 100).toFixed(0)}%   до +1R: ${((reached1R / trades.length) * 100).toFixed(0)}%`);

  console.log('\nПо причинам выхода:');
  const kinds = [...new Set(trades.map((t) => t.exitKind))];
  for (const k of kinds) {
    const g = trades.filter((t) => t.exitKind === k);
    console.log(
      `  ${k.padEnd(30)} ${String(g.length).padStart(4)}  avg ${avg(g.map((t) => t.rNet)).toFixed(2)}R  (${pct(avg(g.map((t) => t.netReturnPct)))})`,
    );
  }
  console.log('\nПо символам (сделки / ожидание R):');
  for (const s of [...new Set(trades.map((t) => t.symbol))]) {
    const g = trades.filter((t) => t.symbol === s);
    console.log(`  ${s.padEnd(12)} ${String(g.length).padStart(3)}  ${avg(g.map((t) => t.rNet)).toFixed(3)}R`);
  }
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * 24 * 3_600_000;
  const warmupMs = 320 * 3_600_000; // запас на индикаторы (300×1h)
  const config = makeConfigService();
  const allTrades: Trade[] = [];

  console.log(`Бэктест: ${SYMBOLS.length} символов, ${DAYS} дней, окно до ${new Date(toMs).toISOString().slice(0, 10)}`);
  for (const symbol of SYMBOLS) {
    try {
      const [c1h, c4h] = await Promise.all([
        fetchHistory(symbol, '1h', fromMs - warmupMs, toMs),
        fetchHistory(symbol, '4h', fromMs - warmupMs - 200 * 4 * 3_600_000, toMs),
      ]);
      if (c1h.length < 400 || c4h.length < 60) {
        console.log(`  ${symbol}: мало истории (1h=${c1h.length}, 4h=${c4h.length}) — пропуск`);
        continue;
      }
      const cursorRef = { t: 0 };
      const publicApi = makePublicApi(c1h, c4h, cursorRef);
      const regime = new RegimeService(config, publicApi);
      const trades = await backtestSymbol(symbol, regime, cursorRef, c1h);
      allTrades.push(...trades);
      console.log(`  ${symbol}: ${trades.length} сделок`);
    } catch (e) {
      console.log(`  ${symbol}: ошибка — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  report(allTrades);
}

void main();
