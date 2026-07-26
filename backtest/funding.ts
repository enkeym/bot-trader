import { SYMBOLS } from './bt-config';
import { fetchFunding, type Funding } from './funding-history';

/**
 * Бэктест funding-rate arbitrage (дельта-нейтральный carry).
 *
 * Позиция: спот-лонг + перп-шорт по той же монете. Ценовой PnL двух ног
 * компенсируется (дельта≈0), доход = собранный фандинг. Перп-шорт ПОЛУЧАЕТ
 * фандинг, когда rate>0, и ПЛАТИТ, когда rate<0 (фандинг каждые 8ч).
 *
 * Честные допущения:
 *  • базис spot/perp на входе/выходе ≈ 0 (для ликвидных перпов) — считаем только
 *    фандинг и комиссии; реальный базис-дрейф добавит небольшой one-time шум.
 *  • капитал = 2× нотионала (1 спот + маржа перпа под 1×), доход считаем НА
 *    капитал (÷2) — так честнее, чем «доходность на нотионал».
 *  • комиссия открытия+закрытия обеих ног ≈ ROUNDTRIP_COST на нотионал.
 */

const DAYS = Number(process.env.BT_DAYS ?? 365);
const ROUNDTRIP_COST = Number(process.env.FA_ROUNDTRIP_COST ?? 0.003); // 0.30% обе ноги in+out

interface PolicyResult {
  netOnCapitalPct: number; // за весь период, на капитал (÷2)
  annualizedPct: number;
  sharpe: number; // по 8ч-доходностям
  maxDdPct: number;
  periods: number;
  flips: number;
}

function annualize(totalPct: number, days: number): number {
  return (totalPct / days) * 365;
}

/** always-on: держим нейтраль весь период, платим комиссию один раз. */
function policyAlwaysOn(fund: Funding[]): PolicyResult {
  const rets = fund.map((f) => f.rate); // доход шорта на нотионал за 8ч
  return summarize(rets, ROUNDTRIP_COST, 1, fund.length);
}

/** regime-filter: держим только когда трейлинг-среднее фандинга > 0 (с гистерезисом). */
function policyRegime(fund: Funding[]): PolicyResult {
  const win = 9; // ~3 дня (9×8ч)
  const rets: number[] = [];
  let inPos: boolean = false;
  let flips = 0;
  for (let i = 0; i < fund.length; i += 1) {
    const from = Math.max(0, i - win);
    const avg =
      fund.slice(from, i).reduce((s, f) => s + f.rate, 0) /
      Math.max(1, i - from);
    const want: boolean = inPos ? avg > -0.00002 : avg > 0.00003; // гистерезис
    if (want !== inPos) {
      flips += 1;
      inPos = want;
    }
    rets.push(inPos ? fund[i].rate : 0);
  }
  return summarize(rets, ROUNDTRIP_COST * flips, flips, fund.length);
}

function summarize(
  rets: number[],
  totalCost: number,
  flips: number,
  periods: number,
): PolicyResult {
  // доход на нотионал за период (в долях), минус издержки; на капитал = ÷2
  const gross = rets.reduce((s, x) => s + x, 0);
  const netNotional = gross - totalCost;
  const netCapital = netNotional / 2;
  const days = (periods * 8) / 24;

  // Sharpe по 8ч-доходностям на капитал
  const perCap = rets.map((x) => x / 2);
  const mean = perCap.reduce((s, x) => s + x, 0) / (perCap.length || 1);
  const varr =
    perCap.reduce((s, x) => s + (x - mean) ** 2, 0) / (perCap.length || 1);
  const sd = Math.sqrt(varr);
  const periodsPerYear = (365 * 24) / 8;
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(periodsPerYear) : 0;

  // эквити-кривая на капитал для max DD
  let eq = 1,
    peak = 1,
    dd = 0;
  for (const x of perCap) {
    eq *= 1 + x;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, (peak - eq) / peak);
  }

  return {
    netOnCapitalPct: netCapital * 100,
    annualizedPct: annualize(netCapital * 100, days),
    sharpe,
    maxDdPct: dd * 100,
    periods,
    flips,
  };
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * 24 * 3_600_000;
  const universe = ['BTCUSDT', 'ETHUSDT', ...SYMBOLS];
  const seen = new Set<string>();

  console.log(
    `Funding-arb бэктест: ${DAYS}д, комиссия роундтрип ${(ROUNDTRIP_COST * 100).toFixed(2)}% (обе ноги in+out)\n`,
  );
  console.log(
    `${'символ'.padEnd(11)} ${'ALWAYS-ON: год%   Sharpe  maxDD  %fund>0'.padEnd(42)} REGIME: год%   Sharpe  maxDD  flips`,
  );
  console.log('-'.repeat(96));

  const rowsAlways: number[] = [];
  const rowsRegime: number[] = [];
  for (const symbol of universe) {
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    const fund = await fetchFunding(symbol, fromMs, toMs);
    if (!fund || fund.length < 100) {
      console.log(`${symbol.padEnd(11)} нет перпа/мало данных`);
      continue;
    }
    const a = policyAlwaysOn(fund);
    const r = policyRegime(fund);
    const posPct = (fund.filter((f) => f.rate > 0).length / fund.length) * 100;
    rowsAlways.push(a.annualizedPct);
    rowsRegime.push(r.annualizedPct);
    const fmt = (x: number) => (x >= 0 ? '+' : '') + x.toFixed(1);
    console.log(
      `${symbol.padEnd(11)} ${(fmt(a.annualizedPct) + '%').padStart(8)}  ${a.sharpe.toFixed(2).padStart(5)}  ${a.maxDdPct.toFixed(1).padStart(5)}%  ${posPct.toFixed(0).padStart(4)}%     ` +
        `${(fmt(r.annualizedPct) + '%').padStart(8)}  ${r.sharpe.toFixed(2).padStart(5)}  ${r.maxDdPct.toFixed(1).padStart(5)}%  ${String(r.flips).padStart(4)}`,
    );
  }
  const avg = (a: number[]) =>
    a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
  console.log('-'.repeat(96));
  console.log(
    `СРЕДНЕЕ по портфелю:  always-on ${avg(rowsAlways).toFixed(1)}%/год   regime ${avg(rowsRegime).toFixed(1)}%/год  (доход на капитал, net комиссий)`,
  );
  console.log(
    '\nПримечание: доход на капитал = 2× нотионала (спот+маржа). Реальный базис-дрейф на входе/выходе не учтён.',
  );
}

void main();
