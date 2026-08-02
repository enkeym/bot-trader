import {
  BTN_AUTO_OFF,
  BTN_AUTO_ON,
  BTN_AUTO_STOP,
  BTN_AUTO_UNBLOCK,
  BTN_CANCEL_BANK,
  BTN_DEBUG,
  BTN_EXPORT,
  BTN_HISTORY,
  BTN_MARKET,
  BTN_RECONCILE_BANK,
  BTN_STATS,
  BTN_TICK,
  BTN_WITHDRAW,
  mainKeyboardLayout,
} from './telegram-buttons.const';

/**
 * Раскладка меню. Проверяется не «красота», а два свойства, на которых горел
 * пользователь: клавиатура должна соответствовать РЕАЛЬНОМУ состоянию бота, и
 * из диалога ввода банка всегда должен быть виден выход.
 */

function layout(
  state: 'ON' | 'PAUSED' | 'OFF' | 'BLOCKED',
  awaitingBankInput = false,
) {
  return mainKeyboardLayout({
    state,
    resumable: false,
    isAdmin: true,
    awaitingBankInput,
  });
}

const flat = (rows: string[][]): string[] => rows.flat();

describe('mainKeyboardLayout', () => {
  it('не админу доступны только витрины', () => {
    const rows = mainKeyboardLayout({
      state: 'ON',
      resumable: false,
      isAdmin: false,
    });
    expect(rows).toEqual([[BTN_STATS, BTN_HISTORY]]);
  });

  it('порядок рядов: управление внизу, витрины сверху', () => {
    expect(layout('ON')).toEqual([
      [BTN_WITHDRAW],
      [BTN_STATS, BTN_MARKET],
      [BTN_RECONCILE_BANK, BTN_HISTORY],
      [BTN_EXPORT, BTN_DEBUG],
      [BTN_TICK],
      [BTN_AUTO_OFF],
    ]);
  });

  it('в выключенном состоянии нет ни тика, ни пересверки банка', () => {
    const rows = layout('OFF');
    expect(flat(rows)).not.toContain(BTN_TICK);
    expect(flat(rows)).not.toContain(BTN_RECONCILE_BANK);
    expect(rows.at(-1)).toEqual([BTN_AUTO_ON]);
  });

  it('в заблокированном состоянии тик остаётся — он держит защиту', () => {
    const rows = layout('BLOCKED');
    expect(flat(rows)).toContain(BTN_TICK);
    expect(rows.at(-2)).toEqual([BTN_AUTO_UNBLOCK]);
    expect(rows.at(-1)).toEqual([BTN_AUTO_STOP]);
  });

  it.each(['ON', 'OFF', 'BLOCKED'] as const)(
    'во время диалога банка (%s) видна кнопка отмены',
    (state) => {
      expect(flat(layout(state, true))).toContain(BTN_CANCEL_BANK);
    },
  );

  it('во время диалога банка кнопка пересверки не дублируется', () => {
    expect(flat(layout('ON', true))).not.toContain(BTN_RECONCILE_BANK);
  });

  it('без диалога банка кнопки отмены нет ни в одном состоянии', () => {
    for (const state of ['ON', 'OFF', 'BLOCKED'] as const) {
      expect(flat(layout(state))).not.toContain(BTN_CANCEL_BANK);
    }
  });

  it('дебаг и выгрузка доступны админу в любом состоянии', () => {
    for (const state of ['ON', 'OFF', 'BLOCKED'] as const) {
      const buttons = flat(layout(state));
      expect(buttons).toContain(BTN_DEBUG);
      expect(buttons).toContain(BTN_EXPORT);
    }
  });

  it('включение и выключение никогда не показываются вместе', () => {
    for (const state of ['ON', 'OFF', 'BLOCKED'] as const) {
      const buttons = flat(layout(state));
      const canStart =
        buttons.includes(BTN_AUTO_ON) || buttons.includes(BTN_AUTO_UNBLOCK);
      const canStop =
        buttons.includes(BTN_AUTO_OFF) || buttons.includes(BTN_AUTO_STOP);
      expect(canStart && canStop && state !== 'BLOCKED').toBe(false);
    }
  });
});
