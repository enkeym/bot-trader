/**
 * Цена/уровень с адекватной точностью. У монет дешевле $1 важны значащие
 * цифры (PEPE ≈ 0.0000123): `toFixed(2)` превращает их в «0.00», и ИИ/отчёты
 * получают мусор. ≥1 — привычные 2 знака; <1 — 5 значащих цифр без хвостовых нулей.
 */
export function fmtPrice(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1) return n.toFixed(2);
  const exp = Math.floor(Math.log10(abs));
  const decimals = Math.min(12, 4 - exp);
  return n.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}
