import { Injectable } from '@nestjs/common';

/** Символ с его momentum-скором (доходность за окно lookback). */
export interface RankedSymbol {
  symbol: string;
  returnPct: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cross-sectional momentum: ранжирование универсума по доходности за lookback дней.
 * Чистый сервис без IO — те же данные на вход дают тот же результат, что и
 * reference-ядро бэктеста (`backtest/momentum-core.ts::simulateCore`). Формула и
 * порядок сортировки должны совпадать буква-в-букву (HR-M1, parity-тест).
 */
@Injectable()
export class MomentumSignalService {
  /**
   * @param closesBySymbol символ → (дата в мс UTC 00:00 → цена закрытия дня)
   * @param asOfMs дата ранжирования (день ребаланса)
   * @param lookbackDays окно доходности в днях
   * @returns символы, отсортированные по убыванию доходности; символы без цены на
   *   asOf или на (asOf − lookback), либо с неположительной базой — исключаются.
   */
  rank(
    closesBySymbol: Map<string, Map<number, number>>,
    asOfMs: number,
    lookbackDays: number,
  ): RankedSymbol[] {
    const ranked: RankedSymbol[] = [];
    for (const [symbol, closes] of closesBySymbol) {
      const cNow = closes.get(asOfMs);
      const cPast = closes.get(asOfMs - lookbackDays * DAY_MS);
      if (cNow == null || cPast == null || cPast <= 0) continue;
      ranked.push({ symbol, returnPct: cNow / cPast - 1 });
    }
    ranked.sort((a, b) => b.returnPct - a.returnPct);
    return ranked;
  }
}
