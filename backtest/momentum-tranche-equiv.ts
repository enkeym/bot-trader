import {
  simulateCore,
  simulateTranchedCore,
  equityFilterCore,
  type CoreSeries,
} from './momentum-core';
import {
  COST,
  FILTER_FLOOR,
  loadHistory,
  MA_LEN,
  metrics,
  REF,
  runBreaker,
} from './momentum-detailed';

/**
 * Проверка ЭКВИВАЛЕНТНОСТИ перед внедрением траншей в прод.
 *
 * `momentum-tranches.ts` доказал пользу идеи, симулируя N независимых фаз и
 * усредняя их дневные ретёрны. В проде так делать неудобно (N отдельных книг),
 * поэтому та же схема записана кольцевым буфером последних N корзин
 * (`simulateTranchedCore`). Если эти две формы разойдутся — прод будет торговать
 * не то, что валидировано, и все числа BT-10 к нему не относятся.
 *
 * Проверяются два инварианта:
 *   1. tranches=1 ≡ старый `simulateCore` (иначе сломан базовый режим);
 *   2. кольцевой буфер ≈ среднее по фазам (различие только в раскладке сетки).
 *
 * Запуск: npx ts-node backtest/momentum-tranche-equiv.ts
 */

const DAY = 24 * 3_600_000;

/** Среднее по N фазам, как в momentum-tranches.ts (эталон полезности). */
function blendOfPhases(
  series: CoreSeries[],
  dates: number[],
  tranches: number,
): number[] {
  const per: number[][] = [];
  for (let i = 0; i < tranches; i += 1) {
    const shift = Math.round((i * REF.rebalDays) / tranches);
    // Фаза = сдвиг сетки дат: тот же приём, что `{ phase }` в simulateDetailed.
    const shifted = dates.slice(shift);
    const r = simulateCore(series, shifted, REF, COST).map((x) => x.r);
    // Выравниваем по общей длине с конца — сравниваем перекрывающийся хвост.
    per.push(r);
  }
  const len = Math.min(...per.map((r) => r.length));
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    let s = 0;
    for (const r of per) s += r[r.length - len + i];
    out.push(s / tranches);
  }
  return out;
}

function ann(rets: number[], t0: number, t1: number): number {
  const eq = rets.reduce((a, r) => a * (1 + r), 1);
  const yrs = (t1 - t0) / (365 * DAY);
  return (eq ** (1 / yrs) - 1) * 100;
}

async function main(): Promise<void> {
  const { series, dates } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);

  // --- Инвариант 1: tranches=1 ≡ simulateCore ---
  const base = simulateCore(series, dates, REF, COST);
  const one = simulateTranchedCore(series, dates, REF, COST, 1);
  let maxDelta = 0;
  for (let i = 0; i < base.length; i += 1) {
    maxDelta = Math.max(maxDelta, Math.abs(base[i].r - one[i].r));
  }
  console.log(
    `Инвариант 1 (tranches=1 ≡ simulateCore): макс |Δ| = ${maxDelta.toExponential(1)} ` +
      `${maxDelta < 1e-12 ? '✅' : '❌ РАСХОЖДЕНИЕ'}`,
  );
  if (maxDelta >= 1e-12) process.exitCode = 1;

  // --- Инвариант 2: кольцевой буфер ≈ среднее по фазам ---
  console.log(
    '\nИнвариант 2: кольцевой буфер против среднего по фазам (с фильтром краха)',
  );
  console.log(
    `${'N'.padEnd(4)} ${'буфер: год / просадка'.padEnd(26)} ${'фазы: год / просадка'.padEnd(26)} breaker@25%`,
  );
  console.log('-'.repeat(76));
  for (const n of [1, 2, 3, 5, 7]) {
    const ring = equityFilterCore(
      simulateTranchedCore(series, dates, REF, COST, n),
      MA_LEN,
      FILTER_FLOOR,
    );
    const mRing = metrics(ring);
    const phases = blendOfPhases(series, dates, n);
    const mPhase = metrics(
      equityFilterCore(
        phases.map((r, i) => ({
          t: dates[dates.length - phases.length + i],
          r,
        })),
        MA_LEN,
        FILTER_FLOOR,
      ),
    );
    const trip = runBreaker(
      ring.map((x) => x.r),
      25,
    ).trippedAt;
    console.log(
      `${String(n).padEnd(4)} ` +
        `${`${mRing.ann.toFixed(1)}% / ${mRing.maxDd.toFixed(1)}%`.padEnd(26)} ` +
        `${`${mPhase.ann.toFixed(1)}% / ${mPhase.maxDd.toFixed(1)}%`.padEnd(26)} ` +
        `${trip == null ? '—' : 'СРАБОТАЛ'}`,
    );
  }
  console.log(
    '\nТочного равенства во втором инварианте НЕ ожидается: у форм разная\n' +
      'раскладка стартовой сетки (буфер набирается постепенно, фазы стартуют\n' +
      'сразу). Ожидается совпадение ПРОФИЛЯ: та же доходность и то же сжатие\n' +
      'просадки. Разойдётся профиль — упрощение неверно и внедрять его нельзя.',
  );
}

void main();
