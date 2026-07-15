import { SimulationService } from './simulation.service';
import type {
  AiBalanceSnapshot,
  AiRuntimeStatus,
  DeepSeekService,
} from '../ai/deepseek.service';

/** Доступ к приватному билдеру строки «ИИ» в /stats. */
type WithAiStatus = { buildAiStatusLines(): Promise<string[]> };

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

function makeService(
  status: Partial<AiRuntimeStatus>,
  balance: AiBalanceSnapshot | null = null,
): WithAiStatus {
  const ai = {
    getRuntimeStatus: () => Promise.resolve({ ...baseStatus, ...status }),
    getBalance: () => Promise.resolve(balance),
  } as unknown as DeepSeekService;

  const svc = Object.create(SimulationService.prototype) as SimulationService;
  Object.assign(svc, { ai });
  return svc as unknown as WithAiStatus;
}

describe('пункт «ИИ» в /stats', () => {
  it('активен: показывает модель, веб-поиск и пинг', async () => {
    const svc = makeService({});

    const lines = await svc.buildAiStatusLines();
    const text = lines.join('\n');

    expect(text).toContain('✅ активен');
    expect(text).toContain('deepseek-v4-pro');
    expect(text).toContain('веб-поиск ✓');
    expect(text).toContain('120 мс');
  });

  it('режим required: сообщает, что без ИИ входы запрещены', async () => {
    const svc = makeService({ required: true });

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('без ИИ входы запрещены');
  });

  it('API не отвечает: показывает причину, а не «активен»', async () => {
    const svc = makeService({
      reachable: false,
      lastError: { reason: 'deepseek_http_401', at: new Date() },
    });

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('⚠️ не отвечает (deepseek_http_401)');
    expect(text).not.toContain('✅ активен');
  });

  it('ключ не задан: честно сообщает, что входы фильтрует только техника', async () => {
    const svc = makeService({ configured: false });

    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('⛔ выключен');
    expect(text).toContain('DEEPSEEK_API_KEY');
  });

  it('не тянет статистику решений в строку статуса', async () => {
    const svc = makeService({});
    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).not.toContain('За 24ч');
    expect(text).not.toContain('За 30д');
    expect(text).not.toContain('Частые флаги SKIP');
  });

  it('депозит ИИ: рисует процент использования и остаток', async () => {
    const svc = makeService(
      {},
      {
        ok: true,
        isAvailable: true,
        currency: 'USD',
        totalBalance: 4,
        maxBalance: 10,
        usedPercent: 60,
        exhausted: false,
      },
    );
    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('Депозит ИИ');
    expect(text).toContain('60%');
    expect(text).toContain('4.00 USD');
    expect(text).not.toContain('токенов с запуска');
  });

  it('депозит ИИ исчерпан: помечает остановку входов', async () => {
    const svc = makeService(
      {},
      {
        ok: true,
        isAvailable: false,
        currency: 'USD',
        totalBalance: 0,
        maxBalance: 10,
        usedPercent: 100,
        exhausted: true,
      },
    );
    const text = (await svc.buildAiStatusLines()).join('\n');
    expect(text).toContain('100%');
    expect(text).toContain('исчерпан');
  });
});
