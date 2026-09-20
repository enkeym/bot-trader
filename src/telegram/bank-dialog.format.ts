import type {
  CapitalChangeOutcome,
  CapitalChangeSkipReason,
} from '../autotrade/momentum-auto-trade.service';
import type { CapitalEntryKind } from '../capital/capital-ledger.util';

/**
 * Диалог банка: решения и тексты. Чистые функции без IO — как и
 * `momentum-report.format.ts`.
 *
 * Здесь живёт ОДНО принципиальное правило (инцидент 2026-08-02): диалог банка
 * запускается из двух разных мест с разным смыслом, и путать их нельзя.
 * - `start` — «▶️ Включить автоторговлю» / «🔓 Разблокировать»: ввод банка это
 *   часть запуска, и по завершении торговля включается.
 * - `reconcile` — «🏦 Пересверить банк» / `/bank`: пользователь просто уточняет
 *   сумму на счёте. Состояние торговли при этом НЕ меняется ни в какую сторону.
 *
 * Раньше оба пути звали `setEnabled(true)`, а отмена в обоих случаях писала
 * «автоторговля не включена». Из-за этого пересверка банка у работающего бота
 * выглядела так, будто она его выключила, а пересверка у выключенного — молча
 * запускала торговлю.
 */

/** Откуда пришёл диалог — от этого зависит, трогаем ли мы автоторговлю. */
export type BankPromptIntent = 'start' | 'reconcile';

/** Состояние бота для текстов (совпадает с `MomentumRuntimeStatus.state`). */
export type BankDialogBotState = 'ON' | 'OFF' | 'BLOCKED';

function fmtUsd(n: number): string {
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Единственное место, где решается, включать ли торговлю после записи банка.
 * Именно поэтому это функция, а не `if` внутри `commitBank`: два места принятия
 * решения когда-нибудь разъедутся (HR-M4 про то же самое, но про режим исполнения).
 */
export function bankDialogEnablesTrading(intent: BankPromptIntent): boolean {
  return intent === 'start';
}

/**
 * Пересобирать ли размер портфеля сразу после записи (HR-M9 п.6). Только
 * реальное движение денег у РАБОТАЮЩЕГО бота: сверка и стартовый банк денег не
 * двигают, а при запуске состав всё равно строит первый тик — пересайз до него
 * открыл бы позиции по буферу корзин, который выключенный бот не ротировал.
 */
export function bankDialogResizesPortfolio(
  intent: BankPromptIntent,
  kind: CapitalEntryKind,
): boolean {
  return (
    intent === 'reconcile' && (kind === 'deposit' || kind === 'withdrawal')
  );
}

/** Строка про пересайз в итоговом сообщении записи банка. */
export function resizeOutcomeLine(outcome: CapitalChangeOutcome): string {
  if (outcome.applied) {
    return outcome.orders > 0
      ? `🔁 Портфель пересобран под новый банк: ${outcome.orders} ордеров, гросс ${fmtUsd(outcome.grossUsdt)} USDT.`
      : '🔁 Портфель уже соответствует новому банку — ордеров не потребовалось.';
  }
  const why: Record<CapitalChangeSkipReason, string> = {
    autotrade_off: 'бот выключен.',
    blocked: 'бот заблокирован аварийным стопом.',
    tick_running:
      'дневной тик ещё идёт — новый размер подхватит ближайший ребаланс.',
    rebalance_due: 'ребаланс уже на ближайшем тике — он учтёт новый банк сам.',
    in_cash:
      'фильтр в кэше, позиций нет — размер применится при возврате в рынок.',
    no_baskets:
      'корзин ещё нет — первый ребаланс соберёт портфель под новый банк.',
    equity_unavailable:
      'эквити сейчас недоступна — повторите пересверку позже или дождитесь ребаланса.',
    prices_incomplete:
      'нет цен по всем ногам — повторите пересверку позже или дождитесь ребаланса.',
    failed: 'ошибка исполнения, подробности в аудите — проверьте позиции.',
  };
  const reason = outcome.reason ? why[outcome.reason] : 'причина не указана.';
  return `⏸ Портфель не пересобирался: ${reason}`;
}

/** Приглашение ввести сумму. */
export function bankPromptMessage(p: {
  intent: BankPromptIntent;
  state: BankDialogBotState;
  /** Эквити с биржи; null — нет ключей или биржа молчит. */
  equityUsdt: number | null;
  netContributedUsdt: number;
  /** null — цены не по всем ногам, ожидаемый банк не посчитан (HR-M8). */
  expectedUsdt: number | null;
  hasPriorEntries: boolean;
}): string {
  const lines: string[] = [];
  if (p.intent === 'reconcile') {
    lines.push('🏦 Пересверка банка. Укажите, сколько сейчас на счёте в USDT.');
    // Главная строка всего диалога: пользователь должен видеть, что кнопка
    // «Пересверить банк» не является кнопкой «стоп» или «старт».
    lines.push(
      p.state === 'ON'
        ? 'Торговля не изменится — бот как работал, так и продолжит.'
        : p.state === 'BLOCKED'
          ? 'Торговля не изменится — бот остаётся заблокирован аварийным стопом.'
          : 'Торговля не изменится — бот остаётся выключенным.',
    );
  } else {
    lines.push('💼 Укажите текущий банк в USDT — с него считается статистика.');
    lines.push('После ввода автоторговля включится.');
  }

  lines.push(
    p.equityUsdt != null
      ? `На бирже сейчас: ${fmtUsd(p.equityUsdt)} USDT`
      : 'Эквити с биржи недоступно (нет ключей или API молчит).',
  );
  lines.push(
    p.hasPriorEntries
      ? `Вложено ранее: ${fmtUsd(p.netContributedUsdt)} USDT · ожидаемый банк: ${
          p.expectedUsdt != null
            ? `${fmtUsd(p.expectedUsdt)} USDT`
            : 'недоступен (нет цен по открытым позициям)'
        }`
      : 'Это первая запись — она станет точкой отсчёта прибыли.',
  );
  lines.push('', 'Пришлите число сообщением. Отмена — /cancel');
  return lines.join('\n');
}

/** Отмена диалога: текст обязан соответствовать тому, что реально произошло. */
export function bankCancelMessage(p: {
  intent: BankPromptIntent;
  state: BankDialogBotState;
  hadPrompt: boolean;
}): string {
  if (!p.hadPrompt) return 'Нечего отменять — диалог ввода банка не запущен.';
  if (p.intent === 'start') {
    return 'Ввод банка отменён — автоторговля не включена.';
  }
  const tail =
    p.state === 'ON'
      ? 'Бот продолжает работать.'
      : p.state === 'BLOCKED'
        ? 'Бот остаётся заблокирован аварийным стопом.'
        : 'Бот остаётся выключенным.';
  return `Пересверка банка отменена — банк не изменён. ${tail}`;
}

/** Итог записи в журнал капитала. */
export function bankCommitMessage(p: {
  intent: BankPromptIntent;
  /** Состояние ПОСЛЕ операции. */
  state: BankDialogBotState;
  kind: CapitalEntryKind;
  declaredUsdt: number;
  amountUsdt: number;
  netContributedUsdt: number;
  /** Ниже него портфель не собирается целиком (docs/STRATEGY.md §1); 0 — не проверять. */
  minWorkingBankUsdt: number;
  /** Итог пересайза портфеля; null — не запускался (см. bankDialogResizesPortfolio). */
  resize?: CapitalChangeOutcome | null;
}): string {
  const head: Record<CapitalEntryKind, string> = {
    initial: `✅ Стартовый банк: ${fmtUsd(p.declaredUsdt)} USDT`,
    deposit: `✅ Пополнение +${fmtUsd(p.amountUsdt)} USDT учтено`,
    withdrawal: `✅ Вывод −${fmtUsd(p.amountUsdt)} USDT учтён`,
    sync: `✅ Банк сверен: ${fmtUsd(p.declaredUsdt)} USDT`,
  };
  const lines = [
    head[p.kind],
    `Вложенный капитал: ${fmtUsd(p.netContributedUsdt)} USDT`,
  ];

  // Ниже этого банка каждая нога оказывается ниже минимального нотионала и
  // молча отбрасывается при конвертации в контракты (HR-M3).
  if (p.minWorkingBankUsdt > 0 && p.netContributedUsdt < p.minWorkingBankUsdt) {
    lines.push(
      '',
      `⚠️ С банком ${fmtUsd(p.netContributedUsdt)} USDT портфель не соберётся целиком — ` +
        `нужно ≈ ${fmtUsd(p.minWorkingBankUsdt)} USDT на все ноги при текущем универсуме и гроссе.`,
    );
  }

  if (p.resize) lines.push('', resizeOutcomeLine(p.resize));

  lines.push('');
  if (p.intent === 'start') {
    lines.push('▶️ Автоторговля включена.');
  } else if (p.state === 'ON') {
    lines.push('▶️ Бот продолжает работать — состояние торговли не менялось.');
  } else if (p.state === 'BLOCKED') {
    lines.push(
      '🛑 Бот заблокирован аварийным стопом — пересверка его не снимает. ' +
        'Снять — кнопкой «🔓 Разблокировать (ввести банк)».',
    );
  } else {
    lines.push(
      '⏹ Бот выключен — пересверка банка его не запускает. ' +
        'Включить — кнопкой «▶️ Включить автоторговлю».',
    );
  }
  return lines.join('\n');
}

/**
 * Подтверждение выключения автоторговли. Раньше кнопка отвечала МОЛЧАНИЕМ
 * (комментарий в коде ссылался на уведомление, которого у momentum-версии нет),
 * из-за чего её жали дважды, а клавиатура оставалась от старого состояния.
 *
 * Про открытые позиции сказано прямо: выключение их не закрывает — это самое
 * неочевидное место во всём боте.
 */
export function autoTradeOffMessage(p: {
  openPositions: number;
  openNotionalUsdt: number;
  blocked: boolean;
}): string {
  const lines = ['⏹ Автоторговля выключена — новых ребалансов не будет.'];
  if (p.openPositions > 0) {
    lines.push(
      '',
      `⚠️ Открытые позиции (${p.openPositions} на ${fmtUsd(p.openNotionalUsdt)} USDT) НЕ закрыты: ` +
        'выключение запрещает только новые входы. Дневной тик продолжит считать эквити ' +
        'и держать аварийный стоп, но корзина со временем устареет.',
    );
  } else {
    lines.push('Открытых позиций нет.');
  }
  if (p.blocked) {
    lines.push('', 'Блокировка аварийного стопа при этом не снята.');
  }
  return lines.join('\n');
}
