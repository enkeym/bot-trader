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
  simulateDetailed,
  type ExecOpts,
} from './momentum-detailed';

/**
 * BT-2 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — лаг исполнения и слиппедж.
 *
 * Бэктест валидации входит по close(t) — по той же цене, из которой посчитан
 * сигнал. Прод узнаёт сигнал только ПОСЛЕ закрытия дневного бара и шлёт
 * market-ордера в 00:05+ UTC. Если edge живёт в первых часах после сигнала,
 * реальная стратегия недоберёт существенную часть. Три проверки:
 *  1) delay-1 — корзина вступает в силу через день (стандарт индустрии);
 *  2) вход по open(t+1) — ближе всего к реальному «00:05 market»;
 *  3) слиппедж 5/10/20/40 bps на сменившиеся ноги, отдельно — удвоенный
 *     слиппедж на альт-ноги (книга MEXC тоньше Binance, где валидировали).
 *
 * ГЕЙТ: delay-1 и open-исполнение оставляют OOS положительным и ≥ 60% базового
 * годового результата. Провал delay-1 → edge был timing-артефактом.
 */

async function main(): Promise<void> {
  const { series, dates, splitMs } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const filt = (r: DailyRet[]): DailyRet[] =>
    equityFilterCore(r, MA_LEN, FILTER_FLOOR);
  const oos = (r: DailyRet[]): DailyRet[] => r.filter((x) => x.t >= splitMs);
  const run = (opts: ExecOpts): DailyRet[] =>
    filt(simulateDetailed(series, dates, REF, COST, opts).rets);

  const base = run({});
  const baseFull = metrics(base);
  const baseOos = metrics(oos(base));

  const variants: Array<{ name: string; opts: ExecOpts }> = [
    { name: 'база (close(t))', opts: {} },
    { name: 'delay-1 день', opts: { signalLagDays: 1 } },
    { name: 'вход по open(t+1)', opts: { fillAtNextOpen: true } },
    {
      name: 'delay-1 + open(t+1)',
      opts: { signalLagDays: 1, fillAtNextOpen: true },
    },
  ];

  console.log('\n' + '='.repeat(88));
  console.log('BT-2.1/2.2: ЛАГ СИГНАЛА И ЦЕНА ВХОДА (с equity-фильтром краха)');
  console.log('='.repeat(88));
  console.log(
    `${'вариант'.padEnd(22)} ${'ВЕСЬ ПЕРИОД'.padEnd(28)} ${'OOS'.padEnd(28)} % от базы`,
  );
  console.log('-'.repeat(88));
  const lagResults = new Map<
    string,
    { full: number; oosAnn: number; oosSharpe: number }
  >();
  for (const v of variants) {
    const r = run(v.opts);
    const full = metrics(r);
    const o = metrics(oos(r));
    const share = baseFull.ann !== 0 ? (full.ann / baseFull.ann) * 100 : 0;
    lagResults.set(v.name, {
      full: full.ann,
      oosAnn: o.ann,
      oosSharpe: o.sharpe,
    });
    console.log(
      `${v.name.padEnd(22)} ${fmtM(full).padEnd(28)} ${fmtM(o).padEnd(28)} ${share.toFixed(0)}%`,
    );
  }

  // ── Слиппедж на оборот ────────────────────────────────────────────────────
  console.log('\n' + '='.repeat(88));
  console.log(
    'BT-2.3: ПРОСКАЛЬЗЫВАНИЕ НА ОБОРОТ (сверх комиссии 0.06%/сторона)',
  );
  console.log('='.repeat(88));
  console.log(
    `${'slippage'.padEnd(22)} ${'ВЕСЬ ПЕРИОД'.padEnd(28)} ${'OOS'.padEnd(28)} % от базы`,
  );
  console.log('-'.repeat(88));
  for (const bps of [5, 10, 20, 40]) {
    for (const altMult of [1, 2]) {
      const opts: ExecOpts = {
        slipRate: bps / 10_000,
        altSlipMultiplier: altMult,
      };
      const r = run(opts);
      const full = metrics(r);
      const o = metrics(oos(r));
      const share = baseFull.ann !== 0 ? (full.ann / baseFull.ann) * 100 : 0;
      const label = `${bps} bps${altMult === 2 ? ' (альты ×2)' : ''}`;
      console.log(
        `${label.padEnd(22)} ${fmtM(full).padEnd(28)} ${fmtM(o).padEnd(28)} ${share.toFixed(0)}%`,
      );
    }
  }

  // ── Худший реалистичный сценарий: как исполняет прод + дорогая книга ───────
  const worst = run({
    signalLagDays: 1,
    fillAtNextOpen: true,
    slipRate: 20 / 10_000,
    altSlipMultiplier: 2,
  });
  console.log('\n' + '='.repeat(88));
  console.log(
    'КОМБИНАЦИЯ «как в проде + дорогая книга» (delay-1, open, 20bps, альты ×2)',
  );
  console.log('='.repeat(88));
  console.log(
    `  весь период ${fmtM(metrics(worst))}   OOS ${fmtM(metrics(oos(worst)))}`,
  );

  // ── Гейт ──────────────────────────────────────────────────────────────────
  const d1 = lagResults.get('delay-1 день')!;
  const op = lagResults.get('вход по open(t+1)')!;
  const okDelay = d1.oosAnn > 0 && d1.full >= 0.6 * baseFull.ann;
  const okOpen = op.oosAnn > 0 && op.full >= 0.6 * baseFull.ann;
  console.log('\n' + '='.repeat(88));
  console.log(
    `ГЕЙТ BT-2 (delay-1 и open: OOS > 0 и ≥ 60% базового ann): ` +
      `${okDelay && okOpen ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'}`,
  );
  console.log(
    `  база ${baseFull.ann.toFixed(1)}%/год (OOS ${baseOos.ann.toFixed(1)}%), ` +
      `delay-1 ${d1.full.toFixed(1)}% (${((d1.full / baseFull.ann) * 100).toFixed(0)}% базы, OOS ${d1.oosAnn.toFixed(1)}%), ` +
      `open ${op.full.toFixed(1)}% (${((op.full / baseFull.ann) * 100).toFixed(0)}% базы, OOS ${op.oosAnn.toFixed(1)}%)`,
  );
  console.log('='.repeat(88));
}

void main();
