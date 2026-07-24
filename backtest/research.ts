import type { KlineCandle } from '../src/market/market-stats.util';
import { ema, rsi } from '../src/strategy/ta.service';
import { fetchHistory } from './mexc-history';
import { SYMBOLS } from './bt-config';

/**
 * Подбор прибыльной стратегии входа. Несколько кандидатов-архетипов гоняются
 * через единый движок выхода. Защита от переподгонки: train (первые 120 дней) /
 * test (последние 60 дней, out-of-sample). Доверяем только тем, кто в плюсе на
 * ОБОИХ отрезках и на многих символах — иначе это пойманная удача.
 *
 * Индикаторы ema/rsi — прод-код (ta.service). ATR/ADX — массивные версии здесь
 * (Уайлдер), т.к. прод даёт только последнее значение (O(n²) на walk-forward).
 * Комиссия 2×0.1% за роундтрип. Вход по close сигнальной свечи.
 */

const DAYS = Number(process.env.BT_DAYS ?? 180);
const TEST_DAYS = Number(process.env.BT_TEST_DAYS ?? 60);
const FEE = 0.001;

// ── индикаторы (массивные) ────────────────────────────────────────────────
function atrArray(c: KlineCandle[], period = 14): number[] {
  const tr: number[] = [];
  for (let i = 0; i < c.length; i += 1) {
    if (i === 0) {
      tr.push(c[i].high - c[i].low);
      continue;
    }
    const pc = c[i - 1].close;
    tr.push(
      Math.max(
        c[i].high - c[i].low,
        Math.abs(c[i].high - pc),
        Math.abs(c[i].low - pc),
      ),
    );
  }
  const out = new Array<number>(c.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < c.length; i += 1) {
    if (i === period) {
      prev = tr.slice(1, period + 1).reduce((s, x) => s + x, 0) / period;
      out[i] = prev;
    } else if (i > period) {
      prev = (prev * (period - 1) + tr[i]) / period;
      out[i] = prev;
    }
  }
  return out;
}

function adxArray(c: KlineCandle[], period = 14): number[] {
  const len = c.length;
  const out = new Array<number>(len).fill(NaN);
  if (len < period * 2) return out;
  const plusDM: number[] = new Array(len).fill(0);
  const minusDM: number[] = new Array(len).fill(0);
  const tr: number[] = new Array(len).fill(0);
  for (let i = 1; i < len; i += 1) {
    const up = c[i].high - c[i - 1].high;
    const down = c[i - 1].low - c[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    const pc = c[i - 1].close;
    tr[i] = Math.max(
      c[i].high - c[i].low,
      Math.abs(c[i].high - pc),
      Math.abs(c[i].low - pc),
    );
  }
  let smPlus = 0,
    smMinus = 0,
    smTr = 0;
  const dx: number[] = new Array(len).fill(NaN);
  for (let i = 1; i < len; i += 1) {
    if (i <= period) {
      smPlus += plusDM[i];
      smMinus += minusDM[i];
      smTr += tr[i];
      if (i === period) {
        const pdi = smTr > 0 ? (100 * smPlus) / smTr : 0;
        const mdi = smTr > 0 ? (100 * smMinus) / smTr : 0;
        dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
      }
      continue;
    }
    smPlus = smPlus - smPlus / period + plusDM[i];
    smMinus = smMinus - smMinus / period + minusDM[i];
    smTr = smTr - smTr / period + tr[i];
    const pdi = smTr > 0 ? (100 * smPlus) / smTr : 0;
    const mdi = smTr > 0 ? (100 * smMinus) / smTr : 0;
    dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  }
  let adx = NaN;
  for (let i = period; i < len; i += 1) {
    if (i === period * 2) {
      const seg = dx
        .slice(period + 1, period * 2 + 1)
        .filter((x) => Number.isFinite(x));
      adx = seg.reduce((s, x) => s + x, 0) / (seg.length || 1);
      out[i] = adx;
    } else if (i > period * 2 && Number.isFinite(dx[i])) {
      adx = (adx * (period - 1) + dx[i]) / period;
      out[i] = adx;
    }
  }
  return out;
}

function rollingMax(vals: number[], win: number, i: number): number {
  let m = -Infinity;
  for (let k = Math.max(0, i - win); k < i; k += 1) m = Math.max(m, vals[k]);
  return m;
}
function rollingMin(vals: number[], win: number, i: number): number {
  let m = Infinity;
  for (let k = Math.max(0, i - win); k < i; k += 1) m = Math.min(m, vals[k]);
  return m;
}

// ── индикаторный пакет символа ────────────────────────────────────────────
interface Ind {
  c: KlineCandle[];
  close: number[];
  high: number[];
  low: number[];
  ema20: number[];
  ema50: number[];
  ema200: number[];
  rsi14: number[];
  adx14: number[];
  atr14: number[];
  trend4hUp: boolean[]; // выровнено по индексу 1h
  btcUp: boolean[]; // BTC close>ema200 на этот момент
}

// ── геометрия выхода ──────────────────────────────────────────────────────
interface Geo {
  slMult: number;
  tp1Mult: number; // 0 = нет частичного тейка
  tp2Mult: number; // 0 = нет фиксированного тейка (только трейл)
  tp1Frac: number;
  trailActMult: number;
  trailDistBefore: number;
  trailDistAfter: number;
  giveback: boolean;
  givebackR: number;
  timeStopHours: number; // 0 = выкл
  emergencyFloorPct: number;
}

interface Strategy {
  name: string;
  geo: Geo;
  entry: (ind: Ind, i: number) => boolean;
}

interface Trade {
  symbol: string;
  netReturnPct: number;
  rNet: number;
  holdHours: number;
  mfeR: number;
  exitKind: string;
  tp1Hit: boolean;
}

// ── движок выхода (порт manageOpenPosition, параметризован Geo) ────────────
function simulateTrade(ind: Ind, i: number, geo: Geo): Trade {
  const entry = ind.close[i];
  const atr = ind.atr14[i];
  const slPrice = entry - geo.slMult * atr;
  const initialStopDist = entry - slPrice;
  const tp1Price = geo.tp1Mult > 0 ? entry + geo.tp1Mult * atr : 0;
  const tp2Price = geo.tp2Mult > 0 ? entry + geo.tp2Mult * atr : 0;
  let peakMark = entry;
  let trailStop = 0;
  let tp1Done = false;
  let bookedReturn = 0;
  let remaining = 1;
  let mfeR = 0;
  let exitKind = 'open_end';
  let exitIdx = ind.c.length - 1;

  for (let j = i + 1; j < ind.c.length; j += 1) {
    const bar = ind.c[j];
    peakMark = Math.max(peakMark, bar.high);
    mfeR = Math.max(mfeR, (bar.high - entry) / initialStopDist);
    const ageHours = j - i;

    const trailDistAfterPct =
      ((initialStopDist * geo.trailDistAfter) / entry) * 100;
    const emergencyPct =
      geo.emergencyFloorPct > 0
        ? Math.max(geo.emergencyFloorPct, 1.3 * trailDistAfterPct)
        : 0;
    const emergencyThreshold = peakMark * (1 - emergencyPct / 100);

    const close = () => {
      bookedReturn += remaining * (bar.close / entry - 1);
      remaining = 0;
    };
    const at = (px: number) => {
      bookedReturn += remaining * (px / entry - 1);
      remaining = 0;
    };

    if (bar.low <= slPrice) {
      at(slPrice);
      exitKind = tp1Done ? 'partial_then_stop' : 'stop_loss';
      exitIdx = j;
      break;
    }
    if (emergencyPct > 0 && bar.low <= emergencyThreshold) {
      at(emergencyThreshold);
      exitKind = 'emergency';
      exitIdx = j;
      break;
    }
    if (trailStop > 0 && bar.low <= trailStop) {
      at(trailStop);
      exitKind = 'trailing';
      exitIdx = j;
      break;
    }
    if (tp2Price > 0 && bar.high >= tp2Price) {
      at(tp2Price);
      exitKind = 'take_profit';
      exitIdx = j;
      break;
    }
    if (!tp1Done && tp1Price > 0 && bar.high >= tp1Price) {
      bookedReturn += geo.tp1Frac * (tp1Price / entry - 1);
      remaining -= geo.tp1Frac;
      tp1Done = true;
    }

    if (!tp1Done && trailStop === 0) {
      if (geo.timeStopHours > 0 && ageHours >= geo.timeStopHours) {
        close();
        exitKind = 'time_stop';
        exitIdx = j;
        break;
      }
      const peakProfitR = (peakMark - entry) / initialStopDist;
      if (
        geo.giveback &&
        geo.givebackR > 0 &&
        peakProfitR >= geo.givebackR &&
        bar.close <= entry
      ) {
        close();
        exitKind = 'giveback';
        exitIdx = j;
        break;
      }
    }

    const trailDist =
      initialStopDist * (tp1Done ? geo.trailDistAfter : geo.trailDistBefore);
    const activationAbs = initialStopDist * geo.trailActMult;
    if (bar.close - entry >= activationAbs && trailDist > 0) {
      trailStop = Math.max(trailStop, bar.close - trailDist, slPrice);
    }
  }
  if (remaining > 0) {
    bookedReturn += remaining * (ind.c[exitIdx].close / entry - 1);
    remaining = 0;
  }

  const netReturn = bookedReturn - 2 * FEE;
  const riskFrac = initialStopDist / entry;
  return {
    symbol: '',
    netReturnPct: netReturn * 100,
    rNet: riskFrac > 0 ? netReturn / riskFrac : 0,
    holdHours: exitIdx - i,
    mfeR,
    exitKind,
    tp1Hit: tp1Done,
  };
}

// ── стратегии-кандидаты ───────────────────────────────────────────────────
const okBase = (ind: Ind, i: number): boolean =>
  Number.isFinite(ind.atr14[i]) &&
  ind.atr14[i] > 0 &&
  Number.isFinite(ind.ema200[i]) &&
  Number.isFinite(ind.adx14[i]);

const STRATEGIES: Strategy[] = [
  {
    // A. Пробой 55-барного максимума в аптренде (классический трендследящий)
    name: 'donchian55_trend',
    geo: {
      slMult: 2,
      tp1Mult: 0,
      tp2Mult: 0,
      tp1Frac: 0,
      trailActMult: 1,
      trailDistBefore: 3,
      trailDistAfter: 3,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.close[i] > rollingMax(ind.high, 55, i) &&
      ind.close[i] > ind.ema200[i] &&
      ind.btcUp[i],
  },
  {
    // B. Пробой 20-барного максимума, стоп плотнее, трейл уже
    name: 'donchian20_trend',
    geo: {
      slMult: 1.5,
      tp1Mult: 0,
      tp2Mult: 0,
      tp1Frac: 0,
      trailActMult: 1,
      trailDistBefore: 2.5,
      trailDistAfter: 2.5,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.close[i] > rollingMax(ind.high, 20, i) &&
      ind.close[i] > ind.ema200[i] &&
      ind.btcUp[i],
  },
  {
    // C. Моментум: стек EMA + растущий ADX + новый 5-барный хай
    name: 'momentum_adx',
    geo: {
      slMult: 1.5,
      tp1Mult: 2,
      tp2Mult: 5,
      tp1Frac: 0.5,
      trailActMult: 1,
      trailDistBefore: 1.5,
      trailDistAfter: 2,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.ema20[i] > ind.ema50[i] &&
      ind.ema50[i] > ind.ema200[i] &&
      ind.adx14[i] > 25 &&
      ind.adx14[i] > ind.adx14[i - 3] &&
      ind.close[i] >= rollingMax(ind.high, 5, i) &&
      ind.btcUp[i],
  },
  {
    // D. Отскок перепроданности В АПТРЕНДЕ (mean-reversion скальп)
    name: 'rsi_dip_uptrend',
    geo: {
      slMult: 1.5,
      tp1Mult: 1,
      tp2Mult: 2,
      tp1Frac: 0.5,
      trailActMult: 0.7,
      trailDistBefore: 1,
      trailDistAfter: 1.2,
      giveback: false,
      givebackR: 0,
      timeStopHours: 12,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.close[i] > ind.ema200[i] &&
      ind.rsi14[i] < 32 &&
      ind.rsi14[i] > ind.rsi14[i - 1],
  },
  {
    // E. Текущий архетип (откат к EMA20 в 4h-тренде), НО с let-run выходами
    name: 'pullback_letrun',
    geo: {
      slMult: 1.5,
      tp1Mult: 0,
      tp2Mult: 6,
      tp1Frac: 0,
      trailActMult: 1,
      trailDistBefore: 2.5,
      trailDistAfter: 2.5,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) => {
      if (!okBase(ind, i) || !ind.trend4hUp[i]) return false;
      const nearEma =
        ind.low[i] <= ind.ema20[i] * 1.003 && ind.close[i] > ind.ema20[i];
      return nearEma && ind.rsi14[i] > ind.rsi14[i - 1] && ind.rsi14[i] < 70;
    },
  },
  {
    // F. Волатильный пробой над EMA20 в аптренде BTC
    name: 'atr_breakout',
    geo: {
      slMult: 2,
      tp1Mult: 0,
      tp2Mult: 0,
      tp1Frac: 0,
      trailActMult: 1,
      trailDistBefore: 3,
      trailDistAfter: 3,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.close[i] > ind.ema20[i] + ind.atr14[i] &&
      ind.close[i - 1] <= ind.ema20[i - 1] + ind.atr14[i - 1] &&
      ind.close[i] > ind.ema200[i] &&
      ind.btcUp[i],
  },
  {
    // G. Донкиан-пробой БЕЗ BTC-фильтра (проверить, помогает ли фильтр)
    name: 'donchian20_nobtc',
    geo: {
      slMult: 1.5,
      tp1Mult: 0,
      tp2Mult: 0,
      tp1Frac: 0,
      trailActMult: 1,
      trailDistBefore: 2.5,
      trailDistAfter: 2.5,
      giveback: false,
      givebackR: 0,
      timeStopHours: 0,
      emergencyFloorPct: 0,
    },
    entry: (ind, i) =>
      okBase(ind, i) &&
      ind.close[i] > rollingMax(ind.high, 20, i) &&
      ind.close[i] > ind.ema200[i],
  },
];

// ── построение индикаторов ────────────────────────────────────────────────
function buildInd(
  c1h: KlineCandle[],
  c4h: KlineCandle[],
  btcUpByTime: Map<number, boolean>,
): Ind {
  const close = c1h.map((x) => x.close);
  const high = c1h.map((x) => x.high);
  const low = c1h.map((x) => x.low);
  const ema20 = ema(close, 20);
  const ema50 = ema(close, 50);
  const ema200 = ema(close, 200);
  const rsi14 = rsi(close, 14);
  const adx14 = adxArray(c1h, 14);
  const atr14 = atrArray(c1h, 14);

  const close4h = c4h.map((x) => x.close);
  const ema50_4h = ema(close4h, 50);
  const trend4hUp = c1h.map((bar) => {
    // последняя ПОЛНОСТЬЮ закрытая 4h-свеча на момент bar
    let k = -1;
    for (let m = 0; m < c4h.length; m += 1) {
      if (c4h[m].openTime + 4 * 3_600_000 <= bar.openTime + 3_600_000) k = m;
      else break;
    }
    if (k < 50) return false;
    return close4h[k] > ema50_4h[k];
  });

  const btcUp = c1h.map((bar) => btcUpByTime.get(bar.openTime) ?? false);
  return {
    c: c1h,
    close,
    high,
    low,
    ema20,
    ema50,
    ema200,
    rsi14,
    adx14,
    atr14,
    trend4hUp,
    btcUp,
  };
}

// ── прогон одной стратегии по символу в диапазоне индексов ─────────────────
function runStrategy(
  ind: Ind,
  strat: Strategy,
  startIdx: number,
  endIdx: number,
): Trade[] {
  const out: Trade[] = [];
  let i = startIdx;
  while (i < endIdx) {
    if (strat.entry(ind, i)) {
      const t = simulateTrade(ind, i, strat.geo);
      out.push(t);
      i += Math.max(1, t.holdHours); // не перекрываем сделки по символу
    } else {
      i += 1;
    }
  }
  return out;
}

interface Stat {
  trades: number;
  winrate: number;
  expR: number;
  pf: number;
  equity: number;
  maxDd: number;
  symbolsPos: number;
  symbolsTot: number;
}
function stat(trades: Trade[]): Stat {
  if (trades.length === 0)
    return {
      trades: 0,
      winrate: 0,
      expR: 0,
      pf: 0,
      equity: 0,
      maxDd: 0,
      symbolsPos: 0,
      symbolsTot: 0,
    };
  const wins = trades.filter((t) => t.netReturnPct > 0);
  const gw = wins.reduce((s, t) => s + t.netReturnPct, 0);
  const gl = Math.abs(
    trades
      .filter((t) => t.netReturnPct <= 0)
      .reduce((s, t) => s + t.netReturnPct, 0),
  );
  let eq = 1,
    peak = 1,
    dd = 0;
  for (const t of trades) {
    eq *= 1 + 0.005 * t.rNet;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, (peak - eq) / peak);
  }
  const bySym = new Map<string, number>();
  for (const t of trades)
    bySym.set(t.symbol, (bySym.get(t.symbol) ?? 0) + t.rNet);
  const symbolsPos = [...bySym.values()].filter((x) => x > 0).length;
  return {
    trades: trades.length,
    winrate: (wins.length / trades.length) * 100,
    expR: trades.reduce((s, t) => s + t.rNet, 0) / trades.length,
    pf: gl > 0 ? gw / gl : Infinity,
    equity: (eq - 1) * 100,
    maxDd: dd * 100,
    symbolsPos,
    symbolsTot: bySym.size,
  };
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * 24 * 3_600_000;
  const warmupMs = 320 * 3_600_000;
  const splitMs = toMs - TEST_DAYS * 24 * 3_600_000;

  // BTC для режим-фильтра
  console.log('Загрузка BTC...');
  const btc1h = await fetchHistory('BTCUSDT', '1h', fromMs - warmupMs, toMs);
  const btcClose = btc1h.map((x) => x.close);
  const btcEma200 = ema(btcClose, 200);
  const btcUpByTime = new Map<number, boolean>();
  btc1h.forEach((bar, idx) =>
    btcUpByTime.set(
      bar.openTime,
      Number.isFinite(btcEma200[idx]) && bar.close > btcEma200[idx],
    ),
  );

  // train/test трейды по каждой стратегии
  const trainT: Record<string, Trade[]> = {};
  const testT: Record<string, Trade[]> = {};
  for (const s of STRATEGIES) {
    trainT[s.name] = [];
    testT[s.name] = [];
  }

  for (const symbol of SYMBOLS) {
    try {
      const [c1h, c4h] = await Promise.all([
        fetchHistory(symbol, '1h', fromMs - warmupMs, toMs),
        fetchHistory(
          symbol,
          '4h',
          fromMs - warmupMs - 200 * 4 * 3_600_000,
          toMs,
        ),
      ]);
      if (c1h.length < 400 || c4h.length < 60) {
        console.log(`  ${symbol}: мало истории — пропуск`);
        continue;
      }
      const ind = buildInd(c1h, c4h, btcUpByTime);
      const warmup = 250;
      let splitIdx = c1h.findIndex((b) => b.openTime >= splitMs);
      if (splitIdx < 0) splitIdx = c1h.length;
      for (const s of STRATEGIES) {
        for (const t of runStrategy(
          ind,
          s,
          warmup,
          Math.min(splitIdx, c1h.length - 1),
        )) {
          t.symbol = symbol;
          trainT[s.name].push(t);
        }
        for (const t of runStrategy(
          ind,
          s,
          Math.max(warmup, splitIdx),
          c1h.length - 1,
        )) {
          t.symbol = symbol;
          testT[s.name].push(t);
        }
      }
      console.log(`  ${symbol}: ок`);
    } catch (e) {
      console.log(
        `  ${symbol}: ошибка — ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  console.log('\n' + '='.repeat(96));
  console.log(
    `ПОДБОР СТРАТЕГИИ  |  train=${DAYS - TEST_DAYS}д  test(OOS)=${TEST_DAYS}д  |  риск 0.5%/сделку`,
  );
  console.log('='.repeat(96));
  const head = `${'стратегия'.padEnd(20)} ${'|'} ${'TRAIN: N  win%  expR    PF    eq%'.padEnd(38)} ${'|'} TEST(OOS): N  win%  expR    PF    eq%   symPos`;
  console.log(head);
  console.log('-'.repeat(96));
  const rows = STRATEGIES.map((s) => ({
    name: s.name,
    tr: stat(trainT[s.name]),
    te: stat(testT[s.name]),
  }));
  rows.sort((a, b) => b.te.expR - a.te.expR);
  for (const r of rows) {
    const f = (x: Stat) =>
      `${String(x.trades).padStart(4)} ${x.winrate.toFixed(0).padStart(4)}% ${x.expR >= 0 ? '+' : ''}${x.expR.toFixed(3)} ${(x.pf === Infinity ? '∞' : x.pf.toFixed(2)).padStart(5)} ${(x.equity >= 0 ? '+' : '') + x.equity.toFixed(0)}%`;
    const mark = r.te.expR > 0 && r.tr.expR > 0 && r.te.pf > 1 ? ' ✅' : '';
    console.log(
      `${r.name.padEnd(20)} | ${f(r.tr).padEnd(38)} | ${f(r.te)}  ${r.te.symbolsPos}/${r.te.symbolsTot}${mark}`,
    );
  }
  console.log(
    '\n✅ = в плюсе И на train, И на out-of-sample тесте (profit factor > 1). Кандидаты в деплой.',
  );
}

void main();
