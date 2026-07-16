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
import { SimulationService } from './simulation.service';
import { SpotPositionService } from './spot-position.service';

/**
 * Дыры §8.5, проявляющиеся только со вторым слотом: осиротевший UNRECONCILED-интент
 * и ротация в уже открытую монету.
 */

type Row = Record<string, unknown>;

function makeSim(p: {
  /** Строки, которые вернёт любой select — здесь это UNRECONCILED-интенты или botState. */
  rows: Row[];
  config?: Record<string, unknown>;
  openSymbols?: string[];
}) {
  const updates: Row[] = [];
  const audits: string[] = [];
  const banned: Set<string>[] = [];

  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(p.rows) }),
      }),
    }),
    update: () => ({
      set: (values: Row) => ({
        where: () => {
          updates.push(values);
          return Promise.resolve();
        },
      }),
    }),
  };

  const config = {
    get: (key: string) => p.config?.[key],
  } as unknown as ConfigService;

  const audit = {
    log: (_lvl: string, action: string) => {
      audits.push(action);
      return Promise.resolve();
    },
  } as unknown as AuditService;

  const scanner = {
    rankCandidates: (b: Set<string>) => {
      banned.push(b);
      return Promise.resolve([]);
    },
  } as unknown as SymbolScannerService;

  const positions = {
    openSymbols: () => Promise.resolve(new Set(p.openSymbols ?? [])),
  } as unknown as SpotPositionService;

  const sim = new SimulationService(
    {} as RiskService,
    {} as OrderIntentService,
    audit,
    config,
    { db } as unknown as DrizzleService,
    {} as MexcSpotService,
    {} as RegimeService,
    {} as DeepSeekService,
    {} as AiDecisionService,
    scanner,
    {} as CapitalService,
    positions,
  );

  return { sim, updates, audits, banned };
}

describe('§8.5.2: блок снимается только когда сверять нечего', () => {
  it('последний UNRECONCILED досверен → блок снят', async () => {
    const s = makeSim({ rows: [] });
    await (
      s.sim as unknown as {
        clearUnreconciledBlock: (r: string) => Promise<void>;
      }
    ).clearUnreconciledBlock('buy_recovered');
    expect(s.updates).toEqual([
      expect.objectContaining({ blockedReason: null, blockedAt: null }),
    ]);
    expect(s.audits).toContain('unreconciled_fill_resolved');
  });

  it('остался второй UNRECONCILED → блок держится, интент не осиротеет', async () => {
    const s = makeSim({ rows: [{ id: 'intent-2' }] });
    await (
      s.sim as unknown as {
        clearUnreconciledBlock: (r: string) => Promise<void>;
      }
    ).clearUnreconciledBlock('sell_recovered');
    expect(s.updates).toEqual([]);
    expect(s.audits).toContain('unreconciled_block_kept');
  });
});

describe('§8.5.3: ротация не целится в открытую позицию', () => {
  const rotationConfig = {
    'strategy.rotationEnabled': true,
    'strategy.rotationMinHoldMs': 0,
    'strategy.rotationNeutralZoneR': 0.3,
    'strategy.rotationMaxPerDay': 2,
    'strategy.rotationScanMinIntervalMs': 0,
    'strategy.rotationMinCandidateScore': 70,
  };

  it('символы всех открытых позиций попадают в banned', async () => {
    const s = makeSim({
      rows: [{ symbolCooldowns: {} }],
      config: rotationConfig,
      openSymbols: ['ETHFIUSDT', 'SOLUSDT'],
    });
    const anySim = s.sim as unknown as Record<string, unknown>;
    anySim.countRotationsToday = () => Promise.resolve(0);

    const res = await (
      anySim.evaluateRotation as (
        p: {
          symbol: string;
          markPrice: number;
          avgEntry: number;
          initialStopDist: number;
        },
        ageMs: number,
      ) => Promise<string | null>
    ).call(
      s.sim,
      {
        symbol: 'ETHFIUSDT',
        markPrice: 1,
        avgEntry: 1,
        initialStopDist: 0.1,
      },
      5_000,
    );

    // Кандидатов нет — ротации нет; проверяем именно то, что ушло в сканер.
    expect(res).toBeNull();
    expect(s.banned).toHaveLength(1);
    expect([...s.banned[0]].sort()).toEqual(['ETHFIUSDT', 'SOLUSDT']);
  });
});
