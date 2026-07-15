/**
 * Anti-martingale сайзинг: риск на сделку (% от эквити) растёт после прибыльной
 * сделки и откатывается после убыточной. Чистые функции — без ConfigService и БД.
 */

export interface RiskLadder {
  /** Стартовый риск, если состояние ещё не инициализировано. */
  base: number;
  /** Пол: ниже не опускаемся даже после серии убытков. */
  min: number;
  /** Потолок: выше не поднимаемся даже после серии прибылей. */
  max: number;
  /** Множитель после прибыльной сделки (> 1). */
  winMult: number;
  /** Множитель после убыточной сделки (< 1). */
  lossMult: number;
}

/**
 * Знаменатель риск-сайзинга (%) с учётом издержек круга (P1-2). Фактический
 * убыток на стопе = slPercent + комиссии круга + буфер слиппеджа, поэтому объём
 * = риск / этот знаменатель. Без издержек реальный убыток на стопе превышает
 * запланированный «riskPercent эквити» — при узком стопе на 25–30 %.
 */
export function riskSizingDenominatorPercent(p: {
  slPercent: number;
  /** Комиссии круга (%), т.е. 2×taker. */
  roundtripFeePercent: number;
  /** Буфер проскальзывания (%). */
  slippageBufferPercent: number;
}): number {
  const fee =
    Number.isFinite(p.roundtripFeePercent) && p.roundtripFeePercent > 0
      ? p.roundtripFeePercent
      : 0;
  const slip =
    Number.isFinite(p.slippageBufferPercent) && p.slippageBufferPercent > 0
      ? p.slippageBufferPercent
      : 0;
  return p.slPercent + fee + slip;
}

export interface AiExitMultipliers {
  slAtrMult: number;
  tp1AtrMult: number;
  tp2AtrMult: number;
}

export interface ClampedAiExitParams extends AiExitMultipliers {
  /** true — итог отличается от дефолтов конфига (ИИ предложил валидную геометрию). */
  applied: boolean;
}

/** Границы поправок множителей ATR от ИИ (P2-3): предлагает ИИ — зажимает код. */
export const AI_EXIT_BOUNDS = {
  sl: { min: 1.0, max: 2.5 },
  tp1: { min: 1.2, max: 3.0 },
  tp2: { min: 2.0, max: 5.0 },
  /** Минимальный R:R TP1/SL с учётом комиссий круга. */
  minTp1OverSl: 1.2,
} as const;

function clampNum(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

/**
 * Жёсткий инвариант P2-3: ИИ может ТОЛЬКО предлагать множители ATR для SL/TP,
 * код их зажимает. Каждое поле clamp'ится в свой диапазон; при нарушении
 * инвариантов (tp1 < tp2, tp1 ≥ sl × 1.2) — полный откат к дефолтам конфига.
 * Невалидные/отсутствующие предложения (null/NaN) заменяются дефолтом поля.
 */
export function clampAiExitParams(p: {
  proposed: {
    slAtrMult?: number | null;
    tp1AtrMult?: number | null;
    tp2AtrMult?: number | null;
  };
  defaults: AiExitMultipliers;
}): ClampedAiExitParams {
  const { proposed, defaults } = p;
  const fallback: ClampedAiExitParams = { ...defaults, applied: false };

  const pick = (raw: number | null | undefined, def: number): number =>
    typeof raw === 'number' && Number.isFinite(raw) ? raw : def;

  const anyProposed =
    typeof proposed.slAtrMult === 'number' ||
    typeof proposed.tp1AtrMult === 'number' ||
    typeof proposed.tp2AtrMult === 'number';
  if (!anyProposed) return fallback;

  const sl = clampNum(
    pick(proposed.slAtrMult, defaults.slAtrMult),
    AI_EXIT_BOUNDS.sl.min,
    AI_EXIT_BOUNDS.sl.max,
  );
  const tp1 = clampNum(
    pick(proposed.tp1AtrMult, defaults.tp1AtrMult),
    AI_EXIT_BOUNDS.tp1.min,
    AI_EXIT_BOUNDS.tp1.max,
  );
  const tp2 = clampNum(
    pick(proposed.tp2AtrMult, defaults.tp2AtrMult),
    AI_EXIT_BOUNDS.tp2.min,
    AI_EXIT_BOUNDS.tp2.max,
  );

  // Инварианты R:R: нарушение — не «чиним», а откатываемся к дефолтам целиком.
  if (tp1 >= tp2) return fallback;
  if (tp1 < sl * AI_EXIT_BOUNDS.minTp1OverSl) return fallback;

  const applied =
    sl !== defaults.slAtrMult ||
    tp1 !== defaults.tp1AtrMult ||
    tp2 !== defaults.tp2AtrMult;
  return { slAtrMult: sl, tp1AtrMult: tp1, tp2AtrMult: tp2, applied };
}

export function clampRiskPercent(value: number, ladder: RiskLadder): number {
  const { min, max } = ladder;
  if (!Number.isFinite(value)) return ladder.base;
  return Math.min(Math.max(value, min), max);
}

/**
 * Следующий риск после закрытия позиции.
 * realizedPnl > 0 — прибыль; 0 и NaN трактуем как убыток (консервативно).
 */
export function nextRiskPercent(p: {
  prev: number;
  realizedPnl: number;
  ladder: RiskLadder;
}): number {
  const { prev, realizedPnl, ladder } = p;
  const current = clampRiskPercent(prev, ladder);
  const win = Number.isFinite(realizedPnl) && realizedPnl > 0;
  const mult = win ? ladder.winMult : ladder.lossMult;
  return clampRiskPercent(current * mult, ladder);
}
