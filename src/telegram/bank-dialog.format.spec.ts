import type { CapitalChangeSkipReason } from '../autotrade/momentum-auto-trade.service';
import {
  autoTradeOffMessage,
  bankCancelMessage,
  bankCommitMessage,
  bankDialogEnablesTrading,
  bankDialogResizesPortfolio,
  bankPromptMessage,
  resizeOutcomeLine,
  type BankDialogBotState,
  type BankPromptIntent,
} from './bank-dialog.format';

/**
 * Диалог банка. Тесты покрывают ОБА входа в него — «▶️ Включить автоторговлю»
 * (`start`) и «🏦 Пересверить банк» (`reconcile`) — во всех трёх состояниях бота,
 * потому что именно на их смешении жил инцидент 2026-08-02: пересверка банка
 * молча включала торговлю, а её отмена писала «автоторговля не включена»
 * работающему боту.
 */

const STATES: BankDialogBotState[] = ['ON', 'OFF', 'BLOCKED'];

function commit(
  intent: BankPromptIntent,
  state: BankDialogBotState,
  over: Partial<Parameters<typeof bankCommitMessage>[0]> = {},
): string {
  return bankCommitMessage({
    intent,
    state,
    kind: 'sync',
    declaredUsdt: 1000,
    amountUsdt: 0,
    netContributedUsdt: 1000,
    minWorkingBankUsdt: 320,
    ...over,
  });
}

describe('решение «включать ли торговлю»', () => {
  it('запуск включает торговлю', () => {
    expect(bankDialogEnablesTrading('start')).toBe(true);
  });

  it('пересверка банка НИКОГДА не включает торговлю', () => {
    expect(bankDialogEnablesTrading('reconcile')).toBe(false);
  });
});

describe('bankPromptMessage', () => {
  const base = {
    equityUsdt: null,
    netContributedUsdt: 1000,
    expectedUsdt: 1016,
    hasPriorEntries: true,
  };

  it('запуск честно предупреждает, что торговля включится', () => {
    const text = bankPromptMessage({ ...base, intent: 'start', state: 'OFF' });
    expect(text).toContain('автоторговля включится');
  });

  it.each(STATES)(
    'пересверка в состоянии %s обещает не трогать торговлю',
    (state) => {
      const text = bankPromptMessage({ ...base, intent: 'reconcile', state });
      expect(text).toContain('Торговля не изменится');
    },
  );

  it('первая запись банка объясняется отдельно', () => {
    const text = bankPromptMessage({
      ...base,
      hasPriorEntries: false,
      intent: 'start',
      state: 'OFF',
    });
    expect(text).toContain('первая запись');
    expect(text).not.toContain('Вложено ранее');
  });

  it('эквити с биржи показывается, когда оно есть', () => {
    const text = bankPromptMessage({
      ...base,
      equityUsdt: 1016.28,
      intent: 'reconcile',
      state: 'ON',
    });
    // Разделитель тысяч у ru-RU — неразрывный пробел, поэтому \s, а не литерал.
    expect(text).toMatch(/На бирже сейчас: 1\s016,28 USDT/);
  });
});

describe('bankCancelMessage', () => {
  it('отмена пересверки у работающего бота не пугает выключением', () => {
    const text = bankCancelMessage({
      intent: 'reconcile',
      state: 'ON',
      hadPrompt: true,
    });
    expect(text).toContain('банк не изменён');
    expect(text).toContain('Бот продолжает работать');
    expect(text).not.toContain('автоторговля не включена');
  });

  it('отмена пересверки у выключенного бота говорит про выключенный бот', () => {
    const text = bankCancelMessage({
      intent: 'reconcile',
      state: 'OFF',
      hadPrompt: true,
    });
    expect(text).toContain('остаётся выключенным');
  });

  it('отмена пересверки у заблокированного не обещает разблокировки', () => {
    const text = bankCancelMessage({
      intent: 'reconcile',
      state: 'BLOCKED',
      hadPrompt: true,
    });
    expect(text).toContain('заблокирован');
  });

  it('отмена запуска сообщает, что торговля не включена', () => {
    const text = bankCancelMessage({
      intent: 'start',
      state: 'OFF',
      hadPrompt: true,
    });
    expect(text).toBe('Ввод банка отменён — автоторговля не включена.');
  });

  it('отмена без активного диалога говорит, что отменять нечего', () => {
    const text = bankCancelMessage({
      intent: 'start',
      state: 'ON',
      hadPrompt: false,
    });
    expect(text).toContain('Нечего отменять');
  });
});

describe('bankCommitMessage', () => {
  it('после запуска сообщает о включении торговли', () => {
    expect(commit('start', 'ON')).toContain('Автоторговля включена');
  });

  it('после пересверки у работающего бота подчёркивает, что ничего не менялось', () => {
    const text = commit('reconcile', 'ON');
    expect(text).toContain('состояние торговли не менялось');
    expect(text).not.toContain('Автоторговля включена');
  });

  it('после пересверки у выключенного бота не делает вид, что он запущен', () => {
    const text = commit('reconcile', 'OFF');
    expect(text).toContain('Бот выключен');
    expect(text).toContain('Включить — кнопкой');
  });

  it('после пересверки у заблокированного объясняет, чем снимается блокировка', () => {
    const text = commit('reconcile', 'BLOCKED');
    expect(text).toContain('Разблокировать');
  });

  it.each([
    ['initial' as const, 'Стартовый банк'],
    ['deposit' as const, 'Пополнение'],
    ['withdrawal' as const, 'Вывод'],
    ['sync' as const, 'Банк сверен'],
  ])('операция %s подписана понятным заголовком', (kind, expected) => {
    expect(commit('reconcile', 'ON', { kind, amountUsdt: 16.28 })).toContain(
      expected,
    );
  });

  it('банк ниже рабочего минимума сопровождается предупреждением', () => {
    const text = commit('start', 'ON', {
      netContributedUsdt: 200,
      minWorkingBankUsdt: 320,
    });
    expect(text).toContain('портфель не соберётся целиком');
  });

  it('достаточного банка предупреждение не касается', () => {
    const text = commit('start', 'ON', {
      netContributedUsdt: 1000,
      minWorkingBankUsdt: 320,
    });
    expect(text).not.toContain('не соберётся');
  });

  it('выключенный минимум (0) предупреждение не включает', () => {
    const text = commit('start', 'ON', {
      netContributedUsdt: 10,
      minWorkingBankUsdt: 0,
    });
    expect(text).not.toContain('не соберётся');
  });

  it('итог пересайза попадает в то же сообщение', () => {
    const text = commit('reconcile', 'ON', {
      kind: 'deposit',
      amountUsdt: 1000,
      resize: { applied: true, orders: 8, grossUsdt: 2000 },
    });
    expect(text).toContain('Портфель пересобран под новый банк: 8 ордеров');
    expect(text).toContain('состояние торговли не менялось');
  });

  it('без пересайза строки про портфель нет', () => {
    expect(commit('reconcile', 'ON', { resize: null })).not.toContain(
      'Портфель',
    );
  });
});

describe('решение «пересобирать ли портфель после записи»', () => {
  it.each(['deposit', 'withdrawal'] as const)(
    'пересверка с движением денег (%s) пересобирает',
    (kind) => {
      expect(bankDialogResizesPortfolio('reconcile', kind)).toBe(true);
    },
  );

  it.each(['initial', 'sync'] as const)(
    'запись без движения денег (%s) не пересобирает',
    (kind) => {
      expect(bankDialogResizesPortfolio('reconcile', kind)).toBe(false);
    },
  );

  it('при запуске не пересобирает — состав строит первый тик', () => {
    expect(bankDialogResizesPortfolio('start', 'deposit')).toBe(false);
  });
});

describe('resizeOutcomeLine', () => {
  it('применён без ордеров — портфель уже соответствует банку', () => {
    expect(
      resizeOutcomeLine({ applied: true, orders: 0, grossUsdt: 1000 }),
    ).toContain('уже соответствует');
  });

  it.each<[CapitalChangeSkipReason, string]>([
    ['autotrade_off', 'бот выключен'],
    ['blocked', 'заблокирован'],
    ['tick_running', 'дневной тик ещё идёт'],
    ['rebalance_due', 'ближайшем тике'],
    ['in_cash', 'фильтр в кэше'],
    ['no_baskets', 'корзин ещё нет'],
    ['equity_unavailable', 'эквити сейчас недоступна'],
    ['prices_incomplete', 'нет цен по всем ногам'],
    ['failed', 'ошибка исполнения'],
  ])('причина %s объясняется словами', (reason, expected) => {
    const text = resizeOutcomeLine({
      applied: false,
      reason,
      orders: 0,
      grossUsdt: 0,
    });
    expect(text).toContain('не пересобирался');
    expect(text).toContain(expected);
  });
});

describe('autoTradeOffMessage', () => {
  it('прямо говорит, что открытые позиции не закрыты', () => {
    const text = autoTradeOffMessage({
      openPositions: 16,
      openNotionalUsdt: 987.65,
      blocked: false,
    });
    expect(text).toContain('НЕ закрыты');
    expect(text).toContain('16');
    expect(text).toContain('987,65');
  });

  it('без позиций не пугает пользователя лишним предупреждением', () => {
    const text = autoTradeOffMessage({
      openPositions: 0,
      openNotionalUsdt: 0,
      blocked: false,
    });
    expect(text).toContain('Открытых позиций нет');
    expect(text).not.toContain('НЕ закрыты');
  });

  it('не создаёт впечатления, что выключение снимает аварийный стоп', () => {
    const text = autoTradeOffMessage({
      openPositions: 0,
      openNotionalUsdt: 0,
      blocked: true,
    });
    expect(text).toContain('не снята');
  });
});
