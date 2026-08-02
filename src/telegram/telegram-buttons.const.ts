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
export const BTN_WITHDRAW = '💸 Доступный вывод';
/**
 * Пересверка банка вне переключения автоторговли — раньше диалог ввода банка
 * открывался только через выключение/включение (BTN_AUTO_ON/BTN_AUTO_UNBLOCK).
 * Без этой кнопки крупный ручной вывод посреди работы стратегии некуда было
 * задекларировать без остановки бота, и он рисковал попасть в дневной тик как
 * необъяснённая просадка (netContributedUsdt не менялся вместе с эквити).
 */
export const BTN_RECONCILE_BANK = '🏦 Пересверить банк';
/**
 * Ручной запуск дневного тика вне расписания (00:05 UTC) — не ждать до следующего cron.
 *
 * УДАЛИТЬ ПЕРЕД LIVE (Фаза 6 плана миграции): это удобство для PAPER-тестирования,
 * которое позволяет дёргать ребаланс мимо валидированного расписания. На боевом
 * счёте ребаланс должен идти строго по cron, как в бэктесте (HR-M1) — ручной
 * запуск по нажатию кнопки в это не укладывается и не тестировался как часть
 * стратегии. См. docs/STRATEGY_MOMENTUM_MIGRATION_PLAN.md, Фаза 6.
 */
export const BTN_TICK = '⚡ Тик сейчас';
/**
 * Самопроверка: прогон всех правил `diagnostics.rules.ts` по текущему
 * состоянию бота. Рядом с выгрузкой не случайно: найдённая проблема
 * заканчивается выгрузкой JSON только по ней — это один сценарий, а не два.
 */
export const BTN_DEBUG = '⚙️ Дебаг';
/** Отмена диалога ввода банка (до первого числа — там ещё нет инлайн-кнопки «Отмена»). */
export const BTN_CANCEL_BANK = '❌ Отмена ввода банка';

/**
 * Раскладка главного меню под текущее состояние автоторговли.
 * Структурный тип вместо импорта AutoTradeRuntimeStatus — чтобы не заводить
 * цикл telegram → autotrade → telegram.
 */
export function mainKeyboardLayout(p: {
  state: 'ON' | 'PAUSED' | 'OFF' | 'BLOCKED';
  resumable: boolean;
  isAdmin: boolean;
  /** true — для пользователя активен диалог ввода банка (есть pending BankPrompt). */
  awaitingBankInput?: boolean;
}): string[][] {
  if (!p.isAdmin) return [[BTN_STATS, BTN_HISTORY]];

  // Порядок рядов — от редкого к частому сверху вниз: в Telegram ближе всего к
  // полю ввода оказывается НИЖНИЙ ряд, поэтому внизу — управление автоторговлей,
  // выше — тик, ещё выше — выгрузка с дебагом, сверху — витрины (статистика,
  // рынок, история, банк).
  const rows: string[][] = [];
  rows.push([BTN_WITHDRAW]);
  rows.push([BTN_STATS, BTN_MARKET]);
  // Пересверка банка нужна только в ON: OFF уже предлагает «Включить
  // автоторговлю», BLOCKED — «Разблокировать (ввести банк)», оба ведут в тот
  // же диалог. Второй вход сюда добавлял бы дублирующую кнопку.
  rows.push(
    p.state === 'ON' && !p.awaitingBankInput
      ? [BTN_RECONCILE_BANK, BTN_HISTORY]
      : [BTN_HISTORY],
  );
  rows.push([BTN_EXPORT, BTN_DEBUG]);

  if (p.state === 'OFF') {
    rows.push([BTN_AUTO_ON]);
    // Кнопка отмены — только пока реально идёт диалог ввода банка (после «▶️»),
    // иначе отменять нечего и она лишь мозолит глаза.
    if (p.awaitingBankInput) rows.push([BTN_CANCEL_BANK]);
    return rows;
  }
  // Ниже — все состояния кроме OFF (ON/BLOCKED/PAUSED): тик везде осмыслен —
  // даже при BLOCKED он обновляет эквити/фильтр (HR-4). При OFF без позиций тик —
  // но-оп, кнопка была бы инертной, поэтому в этой ветке не показывается.
  rows.push([BTN_TICK]);
  if (p.state === 'ON' && p.awaitingBankInput) {
    // В ON кнопки отмены раньше не было вовсе: диалог пересверки банка можно
    // было закрыть только командой /cancel, о которой пользователь не знает.
    rows.push([BTN_CANCEL_BANK]);
  }
  if (p.state === 'BLOCKED') {
    // Разблокировка kill-switch — через «Разблокировать» (с повторным вводом банка);
    // «Остановить полностью» — тот же setEnabled(false), не снимает блокировку.
    rows.push([BTN_AUTO_UNBLOCK]);
    rows.push([BTN_AUTO_STOP]);
    if (p.awaitingBankInput) rows.push([BTN_CANCEL_BANK]);
    return rows;
  }
  if (p.state === 'PAUSED' && p.resumable) {
    rows.push([BTN_AUTO_RESUME]);
  }
  rows.push([BTN_AUTO_OFF]);
  return rows;
}
