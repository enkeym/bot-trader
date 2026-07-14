import { SimulationService } from './simulation.service';
import type { AiRuntimeStatus, DeepSeekService } from '../ai/deepseek.service';
import type { DrizzleService } from '../drizzle/drizzle.service';

/** Доступ к приватному билдеру строки «ИИ» в /stats. */
type WithAiStatus = { buildAiStatusLines(): Promise<string[]> };

type AiDecisionMeta = { consulted: boolean; action?: 'BUY' | 'SKIP' };

const baseStatus: AiRuntimeStatus = {
  configured: true,
  model: 'deepseek-v4-pro',
  webSearch: true,
  webSearchDisabledAtRuntime: false,
  tokensUsedSinceStart: 0,
  consecutiveFailures: 0,
  required: false,
  reachable: true,
  pingMs: 120,
  lastConsultedAt: new Date(Date.now() - 5 * 60_000),
  lastDecision: { action: 'BUY', confidence: 68, symbol: 'SOLUSDT' },
  lastError: null,
  blockedUntil: null,
};

/** Мок drizzle: db.select().from().where() → строки AuditLog. */
function drizzleWith(metas: AiDecisionMeta[]): DrizzleService {
  const rows = metas.map((meta) => ({ meta }));
  return {
    db: {
      select: () => ({
        from: () => ({
          where: () => Promise.resolve(rows),
        }),
      }),
    },
  } as unknown as DrizzleService;
}

function makeService(
  status: Partial<AiRuntimeStatus>,
  metas: AiDecisionMeta[],
): WithAiStatus {
  const ai = {
    getRuntimeStatus: () => Promise.resolve({ ...baseStatus, ...status }),
  } as unknown as DeepSeekService;

  const svc = Object.create(SimulationService.prototype) as SimulationService;
  Object.assign(svc, { ai, drizzle: drizzleWith(metas) });
  return svc as unknown as WithAiStatus;
}

describe('пункт «ИИ» в /stats', () => {
  it('активен: показывает модель, веб-поиск и разбивку решений за 24ч', async () => {
    const svc = makeService({}, [
      { consulted: true, action: 'BUY' },
      { consulted: true, action: 'SKIP' },
      { consulted: true, action: 'SKIP' },
      { consulted: false },
    ]);

    const lines = await svc.buildAiStatusLines();
    const text = lines.join('\n');

    expect(text).toContain('✅ активен');
    expect(text).toContain('deepseek-v4-pro');
    expect(text).toContain('веб-поиск ✓');
    expect(text).toContain('3/4 решений через ИИ (BUY 1 / SKIP 2), сбоев 1');
    expect(text).toContain('BUY 68% по SOLUSDT');
  });

  it('API не отвечает: показывает причину, а не «активен»', async () => {
    const svc = makeService(
      {
        reachable: false,
        lastError: { reason: 'deepseek_http_401', at: new Date() },
      },
      [],
    );

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('⚠️ не отвечает (deepseek_http_401)');
    expect(text).not.toContain('✅ активен');
  });

  it('ключ не задан: честно сообщает, что входы фильтрует только техника', async () => {
    const svc = makeService({ configured: false }, []);

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('⛔ выключен');
    expect(text).toContain('DEEPSEEK_API_KEY');
  });

  it('решений не было: не выдаёт нули за факт работы ИИ', async () => {
    const svc = makeService({ lastDecision: null }, []);

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('За 24ч решений не было');
  });
});
