import { mainKeyboardLayout } from '../telegram/telegram-buttons.const';
import { AutoTradeRuntimeStatus, statusMessage } from './auto-trade.service';

const status = (
  p: Partial<AutoTradeRuntimeStatus> = {},
): AutoTradeRuntimeStatus => ({
  state: 'ON',
  reason: null,
  blockReason: null,
  until: null,
  resumable: false,
  ...p,
});

describe('statusMessage — kill-switch и новые причины паузы', () => {
  it('BLOCKED по просадке банка — жёсткая блокировка без автоснятия', () => {
    const msg = statusMessage(
      status({ state: 'BLOCKED', blockReason: 'equity_drawdown' }),
    );
    expect(msg).toContain('заблокирован');
    expect(msg).toContain('просадка банка');
    expect(msg).toContain('Включить автоторговлю');
  });

  it('BLOCKED по неподтверждённому филлу — просит сверить баланс', () => {
    const msg = statusMessage(
      status({ state: 'BLOCKED', blockReason: 'unreconciled_fill' }),
    );
    expect(msg).toContain('не подтверждено');
  });

  it('банк не введён — входы запрещены с инструкцией', () => {
    const msg = statusMessage(
      status({ state: 'PAUSED', reason: 'bank_not_initialized' }),
    );
    expect(msg).toContain('банк не введён');
  });

  it('ошибки проверки эквити — fail-closed пауза', () => {
    const msg = statusMessage(
      status({ state: 'PAUSED', reason: 'equity_check_failed' }),
    );
    expect(msg).toContain('не удаётся проверить эквити');
  });
});

describe('mainKeyboardLayout — состояние BLOCKED', () => {
  it('BLOCKED: разблокировка через «Включить» + доступно «Выключить»', () => {
    const rows = mainKeyboardLayout({
      state: 'BLOCKED',
      resumable: false,
      isAdmin: true,
    });
    const flat = rows.flat();
    expect(flat).toContain('▶️ Включить автоторговлю');
    expect(flat).toContain('⏹ Выключить автоторговлю');
    expect(flat).not.toContain('▶️ Возобновить');
  });

  it('не-админ не видит управляющих кнопок', () => {
    const rows = mainKeyboardLayout({
      state: 'BLOCKED',
      resumable: false,
      isAdmin: false,
    });
    expect(rows.flat()).toEqual(['📊 Статистика', '📜 История']);
  });
});
