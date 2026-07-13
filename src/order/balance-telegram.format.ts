/** Ответ биржи на MARKET-ордер: база и сумма в валюте котировки (USDT, RUB, …). */
export function parseSpotExchangeFill(ex: unknown): {
  baseQty: number;
  quoteQty: number;
} {
  if (!ex || typeof ex !== 'object') return { baseQty: NaN, quoteQty: NaN };
  const o = ex as Record<string, unknown>;
  const eq = o['executedQty'];
  const baseQty = typeof eq === 'string' ? parseFloat(eq) : Number(eq ?? NaN);
  const cq = o['cummulativeQuoteQty'] ?? o['cumQuote'];
  const quoteQty = typeof cq === 'string' ? parseFloat(cq) : Number(cq ?? NaN);
  return { baseQty, quoteQty };
}
