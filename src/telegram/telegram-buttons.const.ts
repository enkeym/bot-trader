/**
 * Тексты кнопок reply-клавиатуры и её раскладка. Единый источник: раскладку читает
 * и TelegramService (ответы на команды), и AutoTradeService (уведомления из тика) —
 * иначе клавиатура в уведомлении расходится с реальным состоянием бота.
 */
export const BTN_STATS = '📊 Статистика';
export const BTN_HISTORY = '📜 История';
export const BTN_EXPORT = '📦 Выгрузка JSON';
export const BTN_AUTO_ON = '▶️ Включить автоторговлю';
export const BTN_AUTO_OFF = '⏹ Выключить автоторговлю';
export const BTN_AUTO_RESUME = '▶️ Возобновить';
/** Разблокировка kill-switch: тот же setEnabled(true), другая подпись для BLOCKED. */
export const BTN_AUTO_UNBLOCK = '🔓 Разблокировать (ввести банк)';
/** Полная остановка без разблокировки: тот же setEnabled(false), другая подпись для BLOCKED. */
export const BTN_AUTO_STOP = '⛔ Остановить полностью';
export const BTN_MARKET = '📈 Рынок';
export const BTN_AUTOTRADE_STATUS = 'ℹ️ Статус автоторговли';
export const BTN_BANK = '🏦 Банк';
/** Отмена диалога ввода банка (до первого числа — там ещё нет инлайн-кнопки «Отмена»). */
export const BTN_CANCEL_BANK = '❌ Отмена ввода банка';
/** Только показывает подсказку по /reconcile — числа всё равно вводятся отдельным сообщением. */
export const BTN_RECONCILE = '🛠 Восстановить позицию вручную';

/**
 * Раскладка главного меню под текущее состояние автоторговли.
 * Структурный тип вместо импорта AutoTradeRuntimeStatus — чтобы не заводить
 * цикл telegram → autotrade → telegram.
 */
export function mainKeyboardLayout(p: {
  state: 'ON' | 'PAUSED' | 'OFF' | 'BLOCKED';
  resumable: boolean;
  isAdmin: boolean;
}): string[][] {
  const rows: string[][] = [[BTN_STATS, BTN_HISTORY]];
  if (!p.isAdmin) return rows;

  rows.push([BTN_EXPORT, BTN_MARKET]);
  rows.push([BTN_BANK, BTN_AUTOTRADE_STATUS]);
  if (p.state === 'OFF') {
    rows.push([BTN_AUTO_ON]);
    // Диалог ввода банка возможен только до перехода в ON — там же и кнопка отмены.
    rows.push([BTN_CANCEL_BANK]);
    return rows;
  }
  if (p.state === 'BLOCKED') {
    // Разблокировка kill-switch — через «Разблокировать» (с повторным вводом банка);
    // «Остановить полностью» — тот же setEnabled(false), не снимает блокировку.
    rows.push([BTN_AUTO_UNBLOCK]);
    rows.push([BTN_AUTO_STOP]);
    rows.push([BTN_RECONCILE]);
    rows.push([BTN_CANCEL_BANK]);
    return rows;
  }
  if (p.state === 'PAUSED' && p.resumable) {
    rows.push([BTN_AUTO_RESUME]);
  }
  rows.push([BTN_AUTO_OFF]);
  return rows;
}
