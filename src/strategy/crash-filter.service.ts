import { Injectable } from '@nestjs/common';

/**
 * Фильтр краха по собственной кривой эквити стратегии. Экспозиция на СЕГОДНЯ
 * считается по эквити ДО ВЧЕРА включительно (без lookahead — иначе бэктест и прод
 * разойдутся, HR-M2). Совпадает с reference-ядром
 * `backtest/momentum-core.ts::equityFilterCore`.
 */
@Injectable()
export class CrashFilterService {
  /**
   * @param equitySeries дневная эквити стратегии по возрастанию даты; последний
   *   элемент — эквити на конец ВЧЕРАШНЕГО дня (нормированная, старт с 1).
   * @param maLen длина SMA (дней)
   * @param floor экспозиция, когда эквити ниже SMA (0 = полный кэш)
   * @returns множитель экспозиции на сегодня: 1, если вчерашняя эквити > SMA(maLen);
   *   иначе floor. Пока истории меньше maLen — полная экспозиция (1).
   */
  exposureForToday(
    equitySeries: number[],
    maLen: number,
    floor: number,
  ): number {
    const n = equitySeries.length;
    if (n < maLen || maLen <= 0) return 1;
    const window = equitySeries.slice(n - maLen, n);
    const ma = window.reduce((s, x) => s + x, 0) / maLen;
    const yesterday = equitySeries[n - 1];
    return yesterday > ma ? 1 : floor;
  }
}
