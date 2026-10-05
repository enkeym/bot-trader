import { Injectable } from '@nestjs/common';
import type { RankedSymbol } from './momentum-signal.service';

/** Доля гросса корзины, ниже которой нетто-нога считается схлопнувшейся в ноль. */
const NETTED_OUT_EPS = 1e-9;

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
   * корзина весит 1/N гросса СО СВОЕЙ экспозицией; итоговая позиция по
   * символу — НЕТТО по всем корзинам, потому что на бирже позиция по
   * символу одна.
   *
   * Своя экспозиция у каждой корзины — это пер-траншевый crash-фильтр
   * (`docs/STRATEGY_TRANCHE_FILTER_PLAN.md`): в кэш уходит тот транш, чья кривая
   * ушла под SMA, а не весь портфель сразу.
   *
   * Неттинг не меняет доходность (встречные ноги дают ноль и так, и так), зато
   * снижает и оборот, и занятую маржу — поэтому бэктест, считающий транши
   * независимыми книгами, даёт консервативную оценку издержек.
   *
   * Два инварианта под тестом: одна корзина даёт ровно `build()`, а РАВНЫЕ
   * экспозиции дают ровно прежний портфель с одним множителем — иначе
   * переход на вектор молча поменял бы размер позиций.
   *
   * @param exposures множитель 0..1 на КАЖДУЮ корзину, в том же порядке.
   *   Корзина без своего значения считается СТОЯЩЕЙ В КЭШЕ (0): лучше
   *   не торговать её, чем торговать на догадке о решении фильтра.
   */
  buildFromBaskets(
    baskets: Basket[],
    equityUsdt: number,
    exposures: number[],
    cfg: PortfolioConfig,
  ): PortfolioTarget {
    const usable = baskets
      .map((b, i) => ({ basket: b, exposure: exposures[i] ?? 0 }))
      .filter(
        (x) =>
          x.basket.longs.length > 0 &&
          x.basket.shorts.length > 0 &&
          x.exposure > 0,
      );
    if (usable.length === 0 || equityUsdt <= 0) {
      return { legs: [], grossUsdt: 0, droppedDust: [] };
    }

    // Делим на ЗАЯВЛЕННОЕ число корзин, а не на доехавшие: пока буфер
    // набирается после старта, экспозиция должна расти постепенно, а не
    // грузить весь банк в первую же корзину (иначе первые дни бот стоит
    // одной фазой на полном плече — ровно та ставка, от которой уходим).
    const basketGross = (cfg.grossExposure * equityUsdt) / baskets.length;

    const net = new Map<string, number>();
    for (const { basket, exposure } of usable) {
      const add = (symbol: string, dir: number, k: number): void => {
        const perLeg = (0.5 * basketGross * exposure) / k;
        net.set(symbol, (net.get(symbol) ?? 0) + dir * perLeg);
      };
      for (const s of basket.longs) add(s, 1, basket.longs.length);
      for (const s of basket.shorts) add(s, -1, basket.shorts.length);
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
      // Полностью схлопнувшиеся встречные ноги — не пыль: позиции по символу
      // просто нет, оба плеча уменьшились поровну, перекоса это не даёт и
      // пополнение банка его не «вылечит». В droppedDust им не место, иначе
      // диагностика зовёт пополнить банк при любом размере банка.
      // Сравнение с допуском: при разных k и экспозициях float оставляет хвост.
      if (notionalUsdt <= NETTED_OUT_EPS * basketGross) continue;
      if (notionalUsdt < cfg.minLegNotionalUsdt) {
        droppedDust.push(leg);
      } else {
        legs.push(leg);
      }
    }

    const grossPlaced = legs.reduce((s, l) => s + l.notionalUsdt, 0);
    return { legs, grossUsdt: grossPlaced, droppedDust };
  }
}
