import axios from 'axios';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEXC_SYMBOL, UNIVERSE } from './momentum-detailed';

/**
 * Снапшот спецификаций контрактов MEXC для BT-5 (дискретизация в контракты).
 * Это именно СНАПШОТ с датой, а не live-конфиг: тест должен быть
 * воспроизводимым, а спеки биржа меняет. Обновление — `BT_REFRESH_SPECS=1`.
 */

const SPECS_FILE = join(__dirname, 'mexc-contract-specs.json');
const MEXC = process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com';

export interface ContractSpec {
  /** Binance-имя (ключ истории), напр. FILUSDT. */
  symbol: string;
  /** MEXC-тикер, напр. FILECOIN_USDT. */
  mexcSymbol: string;
  /** Сколько базовой монеты в 1 контракте. */
  contractSize: number;
  /** Шаг объёма в контрактах. */
  volUnit: number;
  /** Минимальный объём в контрактах. */
  minVol: number;
  maxVol: number;
  maxLeverage: number;
  /** Цена на момент снятия снапшота — для справки о минимальном нотионале ноги. */
  lastPrice: number;
}

export interface SpecsSnapshot {
  takenAt: string;
  specs: ContractSpec[];
}

interface DetailRow {
  symbol: string;
  contractSize: number;
  volUnit: number;
  minVol: number;
  maxVol: number;
  maxLeverage: number;
}

interface TickerRow {
  symbol: string;
  lastPrice: number;
}

async function fetchAll(): Promise<SpecsSnapshot> {
  const [detailRes, tickerRes] = await Promise.all([
    axios.get(`${MEXC}/api/v1/contract/detail`, { timeout: 30_000 }),
    axios.get(`${MEXC}/api/v1/contract/ticker`, { timeout: 30_000 }),
  ]);
  const details = (detailRes.data as { data: DetailRow[] }).data;
  const tickers = (tickerRes.data as { data: TickerRow[] }).data;
  const byDetail = new Map(details.map((d) => [d.symbol, d]));
  const byTicker = new Map(tickers.map((t) => [t.symbol, t]));

  const specs: ContractSpec[] = [];
  for (const symbol of UNIVERSE) {
    const mexcSymbol = MEXC_SYMBOL[symbol] ?? symbol.replace('USDT', '_USDT');
    const d = byDetail.get(mexcSymbol);
    const t = byTicker.get(mexcSymbol);
    if (d == null) {
      console.log(
        `  ${symbol} (${mexcSymbol}): контракта нет на MEXC — пропуск`,
      );
      continue;
    }
    specs.push({
      symbol,
      mexcSymbol,
      contractSize: d.contractSize,
      volUnit: d.volUnit,
      minVol: d.minVol,
      maxVol: d.maxVol,
      maxLeverage: d.maxLeverage,
      lastPrice: t?.lastPrice ?? 0,
    });
  }
  return { takenAt: new Date().toISOString(), specs };
}

/** Читает снапшот с диска; тянет с биржи только если файла нет (или явный refresh). */
export async function loadSpecs(): Promise<SpecsSnapshot> {
  if (existsSync(SPECS_FILE) && process.env.BT_REFRESH_SPECS !== '1') {
    return JSON.parse(readFileSync(SPECS_FILE, 'utf8')) as SpecsSnapshot;
  }
  const snap = await fetchAll();
  writeFileSync(SPECS_FILE, JSON.stringify(snap, null, 2) + '\n');
  console.log(
    `Снапшот спек MEXC обновлён: ${snap.specs.length} контрактов, ${snap.takenAt}`,
  );
  return snap;
}
