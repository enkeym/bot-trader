import { ConfigService } from '@nestjs/config';
import { AiDecisionService } from '../ai/ai-decision.service';
import { DeepSeekService } from '../ai/deepseek.service';
import { AuditService } from '../audit/audit.service';
import { CapitalService } from '../capital/capital.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { MexcSpotService } from '../mexc/mexc-spot.service';
import { RiskService } from '../risk/risk.service';
import { RegimeService } from '../strategy/regime.service';
import { SymbolScannerService } from '../strategy/symbol-scanner.service';
import { OrderIntentService } from './order-intent.service';
import { SimulationService, SimulationTickResult } from './simulation.service';
import {
  SpotPositionService,
  SpotPositionState,
} from './spot-position.service';

/**
 * Портфельный тик (§5.3.1): сопровождение всех позиций и распределение слотов.
 *
 * Здесь проверяется ТОЛЬКО новая оркестрация. Сопровождение одной позиции
 * (manageSymbol → manageOpenPosition) и путь входа (scanAndOpen/openOnSymbol)
 * заглушены намеренно: это неизменённый код, тянущий за собой биржевые вызовы,
 * а вопрос теста — «кого тик ведёт и идёт ли он искать вход», а не «как он
 * считает трейлинг».
 */

type Stubs = {
  sim: SimulationService;
  managed: string[];
  scanned: number;
  reconciled: number;
  jitters: number;
  openedDirect: string[];
  audits: string[];
};

const position = (symbol: string): SpotPositionState => ({
  id: `id-${symbol}`,
  symbol,
  status: 'open',
  qtyBase: 10,
  avgEntryUsdt: 1,
  avgFillPriceUsdt: 1,
  peakMarkUsdt: 1,
  trailingStopUsdt: 0,
  tpPriceUsdt: 2,
  slPriceUsdt: 0.9,
  tp1PriceUsdt: 1.5,
  tp2PriceUsdt: 2,
  tp1Done: false,
  initialStopDistUsdt: 0.1,
  openedAt: new Date(),
  timeStopExtensionUsed: false,
  riskPercentAtOpen: 0.5,
});

const tickResult = (orderCreated = false): SimulationTickResult => ({
  ok: true,
  executionMode: 'AUTO_EXCHANGE_ONLY',
  orderCreated,
  order: null,
  isTestnet: false,
});

function makeSim(p: {
  open: SpotPositionState[];
  maxConcurrentPositions?: number;
  scannerEnabled?: boolean;
  /** Kill-switch «unreconciled_fill» взведён — тик идёт через сверку (§5.4.1). */
  blocked?: boolean;
  /** Результат сопровождения по каждому символу (по умолчанию — просто hold). */
  manageResult?: (symbol: string) => SimulationTickResult;
}): Stubs {
  const managed: string[] = [];
  const openedDirect: string[] = [];
  const audits: string[] = [];
  let scanned = 0;
  let reconciled = 0;
  let jitters = 0;

  const config = {
    get: (key: string) => {
      switch (key) {
        case 'strategy.maxConcurrentPositions':
          return p.maxConcurrentPositions ?? 1;
        case 'mexc.spotBaseUrl':
          return 'https://api.mexc.com';
        case 'mexc.spotSymbol':
          return 'SOLUSDT';
        case 'executionMode':
          return 'AUTO_EXCHANGE_ONLY';
        default:
          return undefined;
      }
    },
  } as unknown as ConfigService;

  const audit = {
    log: (_lvl: string, action: string) => {
      audits.push(action);
      return Promise.resolve();
    },
  } as unknown as AuditService;

  const binanceSpot = {
    spotExecutionAllowed: () => true,
  } as unknown as MexcSpotService;

  const scanner = {
    enabled: () => p.scannerEnabled ?? true,
  } as unknown as SymbolScannerService;

  const positions = {
    listAll: () => Promise.resolve(p.open),
    // Слоты считаются ПОСЛЕ сопровождения — берём актуальный список.
    countAll: () => Promise.resolve(p.open.length),
  } as unknown as SpotPositionService;

  const sim = new SimulationService(
    {} as RiskService,
    {} as OrderIntentService,
    audit,
    config,
    {} as DrizzleService,
    binanceSpot,
    {} as RegimeService,
    {} as DeepSeekService,
    {} as AiDecisionService,
    scanner,
    {} as CapitalService,
    positions,
  );

  const anySim = sim as unknown as Record<string, unknown>;
  // Швы, введённые рефакторингом: состояние и «протухшие» интенты читаются из БД.
  anySim.loadState = () =>
    Promise.resolve({
      blockedReason: p.blocked ? 'unreconciled_fill' : null,
    });
  anySim.failStalePendingIntents = () => Promise.resolve(false);
  anySim.reconcileUnconfirmedFill = () => {
    reconciled += 1;
    return Promise.resolve(tickResult(false));
  };
  anySim.managementJitterDelay = () => {
    jitters += 1;
    return Promise.resolve();
  };
  anySim.manageSymbol = (pos: SpotPositionState) => {
    managed.push(pos.symbol);
    return Promise.resolve(
      p.manageResult ? p.manageResult(pos.symbol) : tickResult(false),
    );
  };
  anySim.scanAndOpen = () => {
    scanned += 1;
    return Promise.resolve(tickResult(true));
  };
  anySim.openOnSymbol = (symbol: string) => {
    openedDirect.push(symbol);
    return Promise.resolve(tickResult(true));
  };

  return {
    sim,
    managed,
    get scanned() {
      return scanned;
    },
    get reconciled() {
      return reconciled;
    },
    get jitters() {
      return jitters;
    },
    openedDirect,
    audits,
  };
}

const run = (
  s: Stubs,
  over: Partial<{ allowEntries: boolean; managementOnly: boolean }> = {},
) =>
  s.sim.runPairSimulation({
    notionalCap: 0,
    allowEntries: true,
    managementOnly: false,
    ...over,
  });

describe('портфельный тик: паритет при одном слоте', () => {
  it('открытая позиция ведётся и скан НЕ запускается — как до рефакторинга', async () => {
    const s = makeSim({ open: [position('ETHFIUSDT')] });
    await run(s);
    expect(s.managed).toEqual(['ETHFIUSDT']);
    expect(s.scanned).toBe(0);
    expect(s.audits).toContain('entry_skipped_no_free_slot');
  });

  it('без позиций тик идёт искать вход', async () => {
    const s = makeSim({ open: [] });
    await run(s);
    expect(s.managed).toEqual([]);
    expect(s.scanned).toBe(1);
  });
});

describe('портфельный тик: сопровождение нескольких позиций', () => {
  it('ведутся ВСЕ открытые позиции, а не только первая', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT'), position('SOLUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s);
    expect(s.managed).toEqual(['ETHFIUSDT', 'SOLUSDT']);
  });

  it('свободный слот при 2 → после сопровождения идёт скан', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s);
    expect(s.managed).toEqual(['ETHFIUSDT']);
    expect(s.scanned).toBe(1);
  });

  it('все слоты заняты → скана нет', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT'), position('SOLUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s);
    expect(s.scanned).toBe(0);
    expect(s.audits).toContain('entry_skipped_no_free_slot');
  });
});

describe('портфельный тик: вход не мешает выходу', () => {
  it('после ордера в сопровождении вход откладывается на следующий тик', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT')],
      maxConcurrentPositions: 2,
      // Позиция закрылась по SL прямо в этом тике.
      manageResult: () => tickResult(true),
    });
    const res = await run(s);
    expect(res.orderCreated).toBe(true);
    expect(s.scanned).toBe(0);
  });

  it('обе позиции ведутся, даже если первая выдала ордер', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT'), position('SOLUSDT')],
      maxConcurrentPositions: 2,
      manageResult: (sym) => tickResult(sym === 'ETHFIUSDT'),
    });
    await run(s);
    // Сопровождение второй позиции не должно зависеть от судьбы первой:
    // пропуск означал бы, что её SL/трейл не обновлялись этот тик.
    expect(s.managed).toEqual(['ETHFIUSDT', 'SOLUSDT']);
  });
});

describe('портфельный тик: jitter между символами (§5.6)', () => {
  it('пауза стоит МЕЖДУ позициями, а не перед каждой', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT'), position('SOLUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s);
    expect(s.jitters).toBe(1);
  });

  it('один слот — тик не ждёт вообще', async () => {
    const s = makeSim({ open: [position('ETHFIUSDT')] });
    await run(s);
    expect(s.jitters).toBe(0);
  });
});

describe('портфельный тик: kill-switch не глушит сопровождение (§5.4.1)', () => {
  it('здоровая позиция ведётся, пока соседняя сверяется', async () => {
    const pending = { ...position('SOLUSDT'), status: 'reconcile_pending' };
    const s = makeSim({
      open: [position('ETHFIUSDT'), pending as SpotPositionState],
      maxConcurrentPositions: 2,
      blocked: true,
    });
    await run(s);
    // Без этого ETHFIUSDT висела бы без SL/трейла всё время сверки.
    expect(s.managed).toEqual(['ETHFIUSDT']);
    expect(s.reconciled).toBe(1);
  });

  it('входы в заблокированном тике остаются глобально запрещены', async () => {
    const s = makeSim({
      open: [],
      maxConcurrentPositions: 2,
      blocked: true,
    });
    await run(s);
    expect(s.scanned).toBe(0);
    expect(s.openedDirect).toEqual([]);
    expect(s.reconciled).toBe(1);
  });

  it('без блока сверка не дёргается', async () => {
    const s = makeSim({ open: [position('ETHFIUSDT')] });
    await run(s);
    expect(s.reconciled).toBe(0);
  });
});

describe('портфельный тик: быстрый тик и запрет входов', () => {
  it('managementOnly ведёт позиции, но не сканирует', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s, { managementOnly: true });
    expect(s.managed).toEqual(['ETHFIUSDT']);
    expect(s.scanned).toBe(0);
  });

  it('allowEntries=false: позиции ведутся, входа нет', async () => {
    const s = makeSim({
      open: [position('ETHFIUSDT')],
      maxConcurrentPositions: 2,
    });
    await run(s, { allowEntries: false });
    expect(s.managed).toEqual(['ETHFIUSDT']);
    expect(s.scanned).toBe(0);
  });

  it('без сканера вход идёт по паре из конфига', async () => {
    const s = makeSim({ open: [], scannerEnabled: false });
    await run(s);
    expect(s.openedDirect).toEqual(['SOLUSDT']);
    expect(s.scanned).toBe(0);
  });
});
