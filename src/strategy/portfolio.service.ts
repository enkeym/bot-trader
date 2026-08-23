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
  /**
   * Ноги, схлопнувшиеся до пыли при неттинге траншей и потому не открытые.
   * Пустой массив в обычном режиме (одна корзина). Не молчим о них: сумма
   * отброшенного показывает, не стало ли траншей больше, чем тянет банк.
   */
  droppedDust?: TargetLeg[];
}

/** Корзина одного транша: верхняя и нижняя треть ранга на момент её отбора. */
export interface Basket {
  longs: string[];
  shorts: string[];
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
    return { legs, grossUsdt: grossPlaced, droppedDust: [] };
  }

  /**
   * Портфель из НЕСКОЛЬКИХ перекрывающихся корзин (транши, HR-M9). Каждая
   * корзина весит 1/N гросса; итоговая позиция по символу — НЕТТО по всем
   * корзинам, потому что на бирже позиция по символу одна.
   *
   * Неттинг не меняет доходность (встречные ноги дают ноль и так, и так), зато
   * снижает и оборот, и занятую маржу — поэтому бэктест, считающий транши
   * независимыми книгами, даёт консервативную оценку издержек.
   *
   * Одна корзина на входе обязана дать ровно то же, что `build()` — инвариант
   * под тестом: иначе включение траншей молча поменяло бы базовый режим.
   */
  buildFromBaskets(
    baskets: Basket[],
    equityUsdt: number,
    exposureMult: number,
    cfg: PortfolioConfig,
  ): PortfolioTarget {
    const usable = baskets.filter(
      (b) => b.longs.length > 0 && b.shorts.length > 0,
    );
    if (usable.length === 0 || exposureMult <= 0 || equityUsdt <= 0) {
      return { legs: [], grossUsdt: 0, droppedDust: [] };
    }

    const grossUsdt = cfg.grossExposure * equityUsdt * exposureMult;
    // Делим на ЗАЯВЛЕННОЕ число корзин, а не на доехавшие: пока буфер
    // набирается после старта, экспозиция должна расти постепенно, а не
    // грузить весь банк в первую же корзину (иначе первые дни бот стоит
    // одной фазой на полном плече — ровно та ставка, от которой уходим).
    const perBasketGross = grossUsdt / baskets.length;

    const net = new Map<string, number>();
    for (const b of usable) {
      const add = (symbol: string, dir: number, k: number): void => {
        const perLeg = (0.5 * perBasketGross) / k;
        net.set(symbol, (net.get(symbol) ?? 0) + dir * perLeg);
      };
      for (const s of b.longs) add(s, 1, b.longs.length);
      for (const s of b.shorts) add(s, -1, b.shorts.length);
    }

    const legs: TargetLeg[] = [];
    const droppedDust: TargetLeg[] = [];
    for (const [symbol, signed] of net) {
      const notionalUsdt = Math.abs(signed);
      const leg: TargetLeg = {
        symbol,
        side: signed >= 0 ? 'long' : 'short',
        notionalUsdt,
      };
      // Порог применяем к НЕТТО-ноге: именно она уходит ордером на биржу.
      // Ниже порога нога либо не пройдёт minVol, либо округлится в контрактах
      // так грубо, что перекосит нейтральность сильнее, чем её отсутствие.
      // Нулевой нотионал отбрасываем ВСЕГДА, даже при пороге 0: встречные ноги
      // траншей схлопнулись полностью, и позиции по символу просто нет.
      if (notionalUsdt <= 0 || notionalUsdt < cfg.minLegNotionalUsdt) {
        droppedDust.push(leg);
      } else {
        legs.push(leg);
      }
    }

    const grossPlaced = legs.reduce((s, l) => s + l.notionalUsdt, 0);
    return { legs, grossUsdt: grossPlaced, droppedDust };
  }
}
