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
