/**
 * Чистые правила портфеля (§5.2/§5.3): сколько позиций можно держать
 * одновременно и сколько денег им суммарно разрешено занимать.
 *
 * Вынесено из SimulationService, потому что это единственная часть
 * мультипозиционности, которую можно проверить без БД и без биржи.
 */

/** Слоты: сколько параллельных позиций разрешено. */
export function normalizeMaxConcurrentPositions(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  // 0 или мусор означали бы «не торговать вообще» — это не то, что настраивают
  // этим параметром, поэтому пол = 1 (прежнее одно-позиционное поведение).
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

export function hasFreeSlot(p: {
  openPositions: number;
  maxConcurrentPositions: number;
}): boolean {
  return (
    p.openPositions < normalizeMaxConcurrentPositions(p.maxConcurrentPositions)
  );
}

/**
 * Сколько ещё quote-валюты портфель имеет право завести в рынок.
 * Возвращает <= 0, если лимит экспозиции уже выбран — вход должен быть отклонён
 * (`portfolio_exposure`), а не урезан до нуля.
 *
 * maxExposurePercent = 0 означает «лимит выключен» → бюджет не ограничен
 * (Infinity): вызывающий просто не добавляет его в список потолков.
 */
export function portfolioExposureBudgetUsdt(p: {
  equityUsdt: number;
  usedUsdt: number;
  maxExposurePercent: number;
}): number {
  const { equityUsdt, usedUsdt, maxExposurePercent } = p;
  if (!(maxExposurePercent > 0)) return Number.POSITIVE_INFINITY;
  if (!(equityUsdt > 0)) return 0;
  const allowed = (equityUsdt * maxExposurePercent) / 100;
  return allowed - Math.max(0, usedUsdt);
}
