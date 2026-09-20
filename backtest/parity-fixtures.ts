import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreSeries } from './momentum-core';

/**
 * ПИНОВАННЫЕ ряды для parity-тестов (HR-M12).
 *
 * `backtest/.cache` — скрэтч: он не в git, его перегревают и чистят, и каждый
 * прогон кладёт туда файл с новым окном. Пока тесты выбирали оттуда файл
 * «пошире» (`pickWidestCacheFile`), их вход зависел от того, что лежит на
 * диске у конкретной машины: первый же прогон с более широким окном подменял
 * ряд — и parity продолжал честно сверять ФОРМУЛУ, уже на других данных
 * (та же слепая зона, что в HR-M1 и HR-M6).
 *
 * Поэтому вход зафиксирован здесь: символ → конкретный файл в
 * `backtest/fixtures/`, закоммиченный рядом с тестом. Метка источника
 * (`historySourceTag`) входит в имя — XMR берётся с MEXC, а не с делистнувшего
 * его Binance (HR-M10).
 *
 * Обновляешь фикстуру: скопируй файл из `.cache` в `backtest/fixtures/`,
 * поправь строку ниже, прогони оба parity-теста и обнови справочные %/год в
 * `docs/links/parity.md` — меняется ряд, меняются и числа (Δ при этом обязан
 * остаться <1e-9, растёт Δ — это поломка).
 *
 * Окно у всех рядов одно (2021-08-02 → 2026-09-19, 1875 дней): символы обязаны
 * приезжать из одного поколения кэша, иначе ряды кончаются в разные дни.
 */
export const PARITY_FIXTURES: Record<string, string> = {
  BTCUSDT: 'BTCUSDT-1d-1627862400000-1789862400000.json',
  ETHUSDT: 'ETHUSDT-1d-1627862400000-1789862400000.json',
  BNBUSDT: 'BNBUSDT-1d-1627862400000-1789862400000.json',
  XRPUSDT: 'XRPUSDT-1d-1627862400000-1789862400000.json',
  SOLUSDT: 'SOLUSDT-1d-1627862400000-1789862400000.json',
  ADAUSDT: 'ADAUSDT-1d-1627862400000-1789862400000.json',
  DOGEUSDT: 'DOGEUSDT-1d-1627862400000-1789862400000.json',
  LTCUSDT: 'LTCUSDT-1d-1627862400000-1789862400000.json',
  LINKUSDT: 'LINKUSDT-1d-1627862400000-1789862400000.json',
  BCHUSDT: 'BCHUSDT-1d-1627862400000-1789862400000.json',
  ETCUSDT: 'ETCUSDT-1d-1627862400000-1789862400000.json',
  DOTUSDT: 'DOTUSDT-1d-1627862400000-1789862400000.json',
  ATOMUSDT: 'ATOMUSDT-1d-1627862400000-1789862400000.json',
  AVAXUSDT: 'AVAXUSDT-1d-1627862400000-1789862400000.json',
  NEARUSDT: 'NEARUSDT-1d-1627862400000-1789862400000.json',
  FILUSDT: 'FILUSDT-1d-1627862400000-1789862400000.json',
  UNIUSDT: 'UNIUSDT-1d-1627862400000-1789862400000.json',
  AAVEUSDT: 'AAVEUSDT-1d-1627862400000-1789862400000.json',
  INJUSDT: 'INJUSDT-1d-1627862400000-1789862400000.json',
  XMRUSDT: 'XMRUSDT.mexc-1d-1627862400000-1789862400000.json',
  ZECUSDT: 'ZECUSDT-1d-1627862400000-1789862400000.json',
  APTUSDT: 'APTUSDT-1d-1627862400000-1789862400000.json',
  ARBUSDT: 'ARBUSDT-1d-1627862400000-1789862400000.json',
  OPUSDT: 'OPUSDT-1d-1627862400000-1789862400000.json',
  SUIUSDT: 'SUIUSDT-1d-1627862400000-1789862400000.json',
  TRUMPUSDT: 'TRUMPUSDT-1d-1627862400000-1789862400000.json',
  ETHFIUSDT: 'ETHFIUSDT-1d-1627862400000-1789862400000.json',
};

const FIXTURES_DIR = join(__dirname, 'fixtures');

/** Ряд короче — это битая фикстура, а не «молодой листинг»: падаем, не молчим. */
const MIN_CANDLES = 200;

interface RawCandle {
  openTime: number;
  close: number;
}

/**
 * Грузит пинованные ряды в порядке переданного универсума. Нет фикстуры или
 * она обрезана — исключение: молчаливый пропуск символа и есть тот способ,
 * которым XMR два с половиной года отсутствовал в ранге оракула (HR-M10).
 */
export function loadParitySeries(symbols: string[]): CoreSeries[] {
  return symbols.map((symbol) => {
    const file = PARITY_FIXTURES[symbol];
    if (!file) {
      throw new Error(
        `parity: для ${symbol} не пинована фикстура — положи файл в backtest/fixtures и добавь строку в PARITY_FIXTURES`,
      );
    }
    const raw = JSON.parse(
      readFileSync(join(FIXTURES_DIR, file), 'utf8'),
    ) as RawCandle[];
    if (raw.length < MIN_CANDLES) {
      throw new Error(
        `parity: фикстура ${file} — ${raw.length} баров при минимуме ${MIN_CANDLES}, ряд обрезан`,
      );
    }
    const close = new Map<number, number>();
    for (const c of raw) close.set(c.openTime, c.close);
    return { symbol, close };
  });
}
