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

  rows.push([BTN_EXPORT]);
  if (p.state === 'OFF') {
    rows.push([BTN_AUTO_ON]);
    return rows;
  }
  if (p.state === 'BLOCKED') {
    // Разблокировка kill-switch — только через «Включить» (с повторным вводом банка).
    rows.push([BTN_AUTO_ON]);
    rows.push([BTN_AUTO_OFF]);
    return rows;
  }
  if (p.state === 'PAUSED' && p.resumable) {
    rows.push([BTN_AUTO_RESUME]);
  }
  rows.push([BTN_AUTO_OFF]);
  return rows;
}
