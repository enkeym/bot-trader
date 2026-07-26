import { equityFilterCore, type DailyRet } from './momentum-core';
import {
  assertParityWithCore,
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
 * BT-4 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — чувствительность к ФАЗЕ ребаланса.
 *
 * Бэктест ребалансирует в дни `d % 14 === 0`, где d отсчитывается от начала
 * данных — произвольная фаза. Прод стартует с произвольного дня. Если результат
 * сильно зависит от того, в какой день двухнедельки обновлять корзину, — «+27%»
 * может оказаться удачей фазы, а не свойством стратегии.
 *
 * Заодно: та же таблица для `rebalanceDays = 15` — знать, ломает ли edge дрейф
 * каденции (находка F3 из §13 плана миграции; в коде исправлена якорением на
 * границу суток, но устойчивость к 15 дням всё равно надо знать).
 *
 * ГЕЙТ: все 14 фаз положительны на полном периоде, медиана OOS — в разумном
 * коридоре базового результата.
 */

const LIMIT_PCT = Number(process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? 25);

function median(values: number[]): number {
  const a = [...values].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 === 0 ? (a[mid - 1] + a[mid]) / 2 : a[mid];
}

async function main(): Promise<void> {
  const { series, dates, splitMs } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const filt = (r: DailyRet[]): DailyRet[] =>
    equityFilterCore(r, MA_LEN, FILTER_FLOOR);
  const oos = (r: DailyRet[]): DailyRet[] => r.filter((x) => x.t >= splitMs);

  for (const rebalDays of [REF.rebalDays, 15]) {
    const cfg = { ...REF, rebalDays };
    console.log('\n' + '='.repeat(88));
    console.log(
      `BT-4: ФАЗА РЕБАЛАНСА, каденция ${rebalDays}д (lb${cfg.lookback} q${cfg.quantile}, с фильтром краха)`,
    );
    console.log('='.repeat(88));
    console.log(
      `${'фаза'.padEnd(8)} ${'ВЕСЬ ПЕРИОД'.padEnd(28)} ${'OOS'.padEnd(28)} breaker@${LIMIT_PCT}%`,
    );
    console.log('-'.repeat(88));

    const fullAnns: number[] = [];
    const oosAnns: number[] = [];
    const fullSharpes: number[] = [];
    let tripped = 0;
    for (let phase = 0; phase < rebalDays; phase += 1) {
      const r = filt(
        simulateDetailed(series, dates, cfg, COST, { phase }).rets,
      );
      const full = metrics(r);
      const o = metrics(oos(r));
      fullAnns.push(full.ann);
      oosAnns.push(o.ann);
      fullSharpes.push(full.sharpe);
      // Тот же путь, но с правилом прода: просадка > лимита — стоп навсегда.
      // Фаза меняет не только доход, но и глубину просадки — а значит, и то,
      // выжила бы стратегия вообще (BT-3 считал только фазу 0).
      const br = runBreaker(
        r.map((x) => x.r),
        LIMIT_PCT,
      );
      if (br.trippedAt != null) tripped += 1;
      const brText =
        br.trippedAt == null
          ? '—'
          : `СРАБОТАЛ ${new Date(r[br.trippedAt].t).toISOString().slice(0, 10)}`;
      const mark = full.ann > 0 && o.ann > 0 ? ' ✅' : '';
      console.log(
        `${String(phase).padEnd(8)} ${fmtM(full).padEnd(28)} ${(fmtM(o) + mark).padEnd(28)} ${brText}`,
      );
    }
    console.log('-'.repeat(88));
    console.log(
      `весь период: min ${Math.min(...fullAnns).toFixed(1)}%  медиана ${median(fullAnns).toFixed(1)}%  max ${Math.max(...fullAnns).toFixed(1)}%  ` +
        `(Sharpe медиана ${median(fullSharpes).toFixed(2)})`,
    );
    console.log(
      `OOS:         min ${Math.min(...oosAnns).toFixed(1)}%  медиана ${median(oosAnns).toFixed(1)}%  max ${Math.max(...oosAnns).toFixed(1)}%`,
    );
    const allPositive = fullAnns.every((x) => x > 0);
    const oosPositive = oosAnns.filter((x) => x > 0).length;
    console.log(
      `ГЕЙТ (все ${rebalDays} фаз > 0 на полном периоде): ${allPositive ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'}` +
        `   |   OOS положительных: ${oosPositive}/${rebalDays}`,
    );
    console.log(
      `breaker@${LIMIT_PCT}% сработал бы на ${tripped}/${rebalDays} фаз исторического пути — ` +
        `цена того, что валидация смотрела только фазу 0.`,
    );
  }
}

void main();
