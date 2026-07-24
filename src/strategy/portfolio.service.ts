import { Injectable } from '@nestjs/common';
import type { RankedSymbol } from './momentum-signal.service';

/** Целевая нога портфеля (одна позиция). */
export interface TargetLeg {
  symbol: string;
  side: 'long' | 'short';
  notionalUsdt: number;
}
export interface PortfolioTarget {
  legs: TargetLeg[];
  grossUsdt: number;
}
export interface PortfolioConfig {
  quantile: number; // доля корзины в каждую ногу (0.33 = треть)
  grossExposure: number; // гросс как доля equity (≤1.0)
  minLegNotionalUsdt: number; // ноги ниже — не открываем
}

/**
 * Построение долларно-нейтрального портфеля: лонг верхняя треть ранга, шорт нижняя
 * треть, равные доли, суммарно 50% гросса в лонги и 50% в шорты. Чистый сервис.
 * Нейтральность (Σ лонг ≈ Σ шорт) — источник низкой корреляции с рынком (HR-M3).
 */
@Injectable()
export class PortfolioService {
  /**
   * @param ranked отсортированный по убыванию доходности ранг (из MomentumSignalService)
   * @param equityUsdt текущая эквити стратегии
   * @param exposureMult множитель экспозиции 0..1 (из CrashFilterService)
   * @param cfg параметры корзины
   */
  build(
    ranked: RankedSymbol[],
    equityUsdt: number,
    exposureMult: number,
    cfg: PortfolioConfig,
  ): PortfolioTarget {
    if (ranked.length < 6 || exposureMult <= 0 || equityUsdt <= 0) {
      return { legs: [], grossUsdt: 0 };
    }
    const k = Math.max(1, Math.floor(ranked.length * cfg.quantile));
    const grossUsdt = cfg.grossExposure * equityUsdt * exposureMult;
    const perLeg = (0.5 * grossUsdt) / k; // 50% гросса на ногу, равными долями

    const legs: TargetLeg[] = [];
    if (perLeg >= cfg.minLegNotionalUsdt) {
      for (const r of ranked.slice(0, k)) {
        legs.push({ symbol: r.symbol, side: 'long', notionalUsdt: perLeg });
      }
      for (const r of ranked.slice(-k)) {
        legs.push({ symbol: r.symbol, side: 'short', notionalUsdt: perLeg });
      }
    }
    const grossPlaced = legs.reduce((s, l) => s + l.notionalUsdt, 0);
    return { legs, grossUsdt: grossPlaced };
  }
}
