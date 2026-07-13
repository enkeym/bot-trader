/**
 * Cooldown на повторный вход в только что закрытый символ. Убыточное закрытие
 * банит символ дольше (symbolLossCooldownMs), любое другое — на короткий
 * нейтральный срок (symbolReentryCooldownMs), чтобы сканер каждый раз реально
 * пересматривал кандидатов, а не тут же переоткрывал ту же валюту.
 */
export function computeSymbolCooldownUntil(p: {
  now: number;
  realizedPnl: number;
  reentryCooldownMs: number;
  lossCooldownMs: number;
}): number {
  const { now, realizedPnl, reentryCooldownMs, lossCooldownMs } = p;
  const isLoss = !Number.isFinite(realizedPnl) || realizedPnl < 0;
  return now + (isLoss ? lossCooldownMs : reentryCooldownMs);
}
