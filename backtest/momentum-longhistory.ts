import { equityFilterCore, type DailyRet } from './momentum-core';
import {
  assertParityWithCore,
  byYear,
  COST,
  FILTER_FLOOR,
  fmtM,
  loadHistory,
  MA_LEN,
  metrics,
  REF,
  runBreaker,
  simulateDetailed,
} from './momentum-detailed';

/**
 * BT-7 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — удлинение истории до 5 лет.
 *
 * Кэш валидации (~3 года, с середины 2023) не содержит ни одного полного
 * медвежьего цикла. Фильтр краха проверен только на бычье-боковом рынке. Полный
 * тест невозможен (многих альтов в 2022 не существовало, выжившие дают
 * survivorship bias) — но грубая проверка ЗНАКА обязана быть: работает ли
 * защита на медведе и сколько времени она держит стратегию в кэше.
 *
 * ГЕЙТ мягкий: с фильтром 2022 не хуже ~−5%…0%, и фильтр большую часть 2022 в
 * кэше. Сильный минус — НЕ повод перетюнить floor/MA (это data mining), а повод
 * зафиксировать риск в `docs/STRATEGY.md` и снизить стартовый гросс на Фазе 6.
 */

const DAYS = Number(process.env.BT_DAYS ?? 1825);

/** Доля дней в рынке (экспозиция 1) по годам — считаем той же формулой, что оракул. */
function inMarketByYear(rets: DailyRet[], maLen: number): Map<number, number> {
  const eqS: number[] = [];
  let eq = 1;
  const total = new Map<number, number>();
  const inMkt = new Map<number, number>();
  for (let i = 0; i < rets.length; i += 1) {
    let exp = 1;
    if (i >= maLen) {
      const ma = eqS.slice(i - maLen, i).reduce((s, x) => s + x, 0) / maLen;
      exp = eqS[i - 1] > ma ? 1 : 0;
    }
    const y = new Date(rets[i].t).getUTCFullYear();
    total.set(y, (total.get(y) ?? 0) + 1);
    if (exp > 0) inMkt.set(y, (inMkt.get(y) ?? 0) + 1);
    eq *= 1 + rets[i].r;
    eqS.push(eq);
  }
  const out = new Map<number, number>();
  for (const [y, n] of total) out.set(y, ((inMkt.get(y) ?? 0) / n) * 100);
  return out;
}

async function main(): Promise<void> {
  const { series, dates } = await loadHistory(DAYS);
  console.log(
    `\nСимволов с историей ≥200 дней: ${series.length} (из полного универсума), дней: ${dates.length}`,
  );
  const first = new Date(dates[0]).toISOString().slice(0, 10);
  const last = new Date(dates[dates.length - 1]).toISOString().slice(0, 10);
  console.log(`Период: ${first} … ${last}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const base = simulateDetailed(series, dates, REF, COST).rets;
  const filtered = equityFilterCore(base, MA_LEN, FILTER_FLOOR);
  const inMkt = inMarketByYear(base, MA_LEN);

  console.log('\n' + '='.repeat(88));
  console.log(
    `BT-7: ДЛИННАЯ ИСТОРИЯ (${DAYS}д), боевой конфиг lb${REF.lookback} rebal${REF.rebalDays} q${REF.quantile}`,
  );
  console.log('='.repeat(88));
  console.log(`  без фильтра:  ${fmtM(metrics(base))}`);
  console.log(`  с фильтром:   ${fmtM(metrics(filtered))}`);

  console.log('\nПО ГОДАМ:');
  console.log(
    `${'год'.padEnd(6)} ${'БЕЗ ФИЛЬТРА'.padEnd(28)} ${'С ФИЛЬТРОМ'.padEnd(28)} % в рынке`,
  );
  console.log('-'.repeat(88));
  const baseByYear = new Map(byYear(base));
  for (const [y, m] of byYear(filtered)) {
    const b = baseByYear.get(y);
    console.log(
      `${String(y).padEnd(6)} ${(b ? fmtM(b) : '—').padEnd(28)} ${fmtM(m).padEnd(28)} ${(inMkt.get(y) ?? 0).toFixed(0)}%`,
    );
  }

  // Есть ли в выборке медвежий год вообще — иначе тест ничего не проверил.
  const years = [...baseByYear.keys()].sort();
  const bear = years.filter((y) => y <= 2022);
  console.log('\n' + '='.repeat(88));
  if (bear.length === 0) {
    console.log(
      'ГЕЙТ BT-7: ⚠️ НЕ ПРОВЕРЕН — в данных нет 2022 года. Binance отдаёт историю, но ' +
        'по большинству символов универсума её нет (листинги позже) — загрузчик их отбрасывает.',
    );
  } else {
    const bearMetrics = bear
      .map((y) => {
        const m = byYear(filtered).find(([yy]) => yy === y);
        return m ? { year: y, ann: m[1].ann, inMkt: inMkt.get(y) ?? 0 } : null;
      })
      .filter(
        (x): x is { year: number; ann: number; inMkt: number } => x != null,
      );
    const worst = Math.min(...bearMetrics.map((x) => x.ann));
    const pass = worst >= -5;
    console.log(
      `ГЕЙТ BT-7 (медвежьи годы с фильтром не хуже −5%/год): ${pass ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'}`,
    );
    for (const b of bearMetrics) {
      console.log(
        `  ${b.year}: ${b.ann.toFixed(1)}%/год, в рынке ${b.inMkt.toFixed(0)}% времени`,
      );
    }
  }

  const br = runBreaker(
    filtered.map((x) => x.r),
    Number(process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? 25),
  );
  console.log(
    `Circuit breaker на этой длине истории: ${
      br.trippedAt == null
        ? `не сработал (макс. просадка ${br.maxDdPct.toFixed(1)}%)`
        : `СРАБОТАЛ ${new Date(filtered[br.trippedAt].t).toISOString().slice(0, 10)}`
    }`,
  );
  console.log('='.repeat(88));
}

void main();
