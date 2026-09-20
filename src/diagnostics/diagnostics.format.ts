import type {
  DiagnosticsReport,
  DiagnosticsSummary,
} from './diagnostics.types';

/**
 * Текст отчёта самопроверки для Telegram. Чистые функции без IO — как и
 * `momentum-report.format.ts`: данные собирает сервис, здесь только формулировки,
 * поэтому текст проверяется тестами.
 *
 * Адресат — не разработчик: он может остановить бота, включить его и изменить
 * банк. Поэтому в каждой находке обязательны две вещи — что случилось и что
 * делать, а вся техника уходит в выгрузку JSON.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Больше находок в одно сообщение не влезает: лимит Telegram — 4000 символов,
 * а одна находка с объяснением и рекомендацией занимает до ~500. Остальное
 * уходит в выгрузку, поэтому обрезка ничего не теряет.
 */
const MAX_FINDINGS_SHOWN = 6;

function plural(n: number, forms: [string, string, string]): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return forms[2];
  if (mod10 === 1) return forms[0];
  if (mod10 >= 2 && mod10 <= 4) return forms[1];
  return forms[2];
}

function fmt(n: number | null, digits = 2): string {
  return n == null ? 'н/д' : n.toFixed(digits);
}

function dayStr(ms: number | null): string {
  return ms == null ? 'н/д' : new Date(ms).toISOString().slice(0, 10);
}

/** «через 6 дн» / «просрочен на 2 дн» — пользователю важен срок, а не дата. */
function rebalanceEta(atMs: number | null, nowMs: number): string {
  if (atMs == null) return 'ещё не планировался';
  const diffDays = Math.round((atMs - nowMs) / DAY_MS);
  if (diffDays > 0) {
    return `через ${diffDays} ${plural(diffDays, ['день', 'дня', 'дней'])} (${dayStr(atMs)})`;
  }
  if (diffDays === 0) return `сегодня (${dayStr(atMs)})`;
  const late = Math.abs(diffDays);
  return `просрочен на ${late} ${plural(late, ['день', 'дня', 'дней'])} (${dayStr(atMs)})`;
}

function stateLine(s: DiagnosticsSummary): string {
  const state =
    s.state === 'BLOCKED'
      ? `заблокирован (${s.blockedReason ?? 'причина не указана'})`
      : s.state === 'ON'
        ? 'включён'
        : 'выключен';
  // Та же формулировка, что в `/stats`: при нескольких траншах «в рынке» —
  // это доля, транш в кэше при остальных в рынке — штатное состояние (HR-M12).
  const filter =
    s.tranches > 1
      ? `в рынке ${s.lanesInMarket} из ${s.tranches} траншей`
      : s.inMarket
        ? 'в рынке'
        : 'в кэше';
  return `Режим: ${s.executionMode} · бот ${state} · фильтр ${filter}`;
}

/** Ключевые числа — их полезно видеть и когда всё зелено. */
function summaryBlock(report: DiagnosticsReport): string[] {
  const s = report.summary;
  const lines = [stateLine(s)];
  lines.push(
    `Банк: ${fmt(s.equityUsdt)} USDT · вложено ${fmt(s.netContributedUsdt)}`,
  );
  if (s.openPositions > 0) {
    lines.push(
      `Портфель: ${s.openPositions} ${plural(s.openPositions, ['нога', 'ноги', 'ног'])} · ` +
        `лонги ${fmt(s.longNotionalUsdt)} vs шорты ${fmt(s.shortNotionalUsdt)} USDT` +
        (s.skewPercent != null ? ` · перекос ${fmt(s.skewPercent, 1)}%` : ''),
    );
  } else {
    lines.push('Портфель: позиций нет');
  }
  lines.push(
    `Кривая стратегии: ${s.curveDays} ${plural(s.curveDays, ['день', 'дня', 'дней'])}` +
      (s.lastCurveDateMs != null
        ? `, последняя за ${dayStr(s.lastCurveDateMs)}`
        : ''),
  );
  lines.push(
    `Ребаланс: ${rebalanceEta(s.nextRebalanceAtMs, report.checkedAtMs)}`,
  );
  if (s.drawdownPercent != null) {
    lines.push(
      `Просадка: ${fmt(s.drawdownPercent, 1)}% (аварийный стоп при ${s.drawdownLimitPercent}%)`,
    );
  }
  return lines;
}

/**
 * Полный отчёт самопроверки. Зелёная галочка — только когда не найдено ни одной
 * находки: «предупреждений нет» и «ошибок нет» пользователю неразличимы, поэтому
 * любое отклонение показывается явно.
 */
export function formatDiagnosticsReport(report: DiagnosticsReport): string {
  const errors = report.findings.filter((f) => f.severity === 'error');
  const warns = report.findings.filter((f) => f.severity === 'warn');
  const lines: string[] = [];

  if (report.findings.length === 0) {
    lines.push('✅ Всё корректно работает');
  } else {
    const parts: string[] = [];
    if (errors.length > 0) {
      parts.push(
        `${errors.length} ${plural(errors.length, ['ошибка', 'ошибки', 'ошибок'])}`,
      );
    }
    if (warns.length > 0) {
      parts.push(
        `${warns.length} ${plural(warns.length, ['предупреждение', 'предупреждения', 'предупреждений'])}`,
      );
    }
    lines.push(
      `${errors.length > 0 ? '🛑' : '⚠️'} Найдено: ${parts.join(' и ')}`,
    );
  }

  lines.push('');
  lines.push(...summaryBlock(report));

  const shown = report.findings.slice(0, MAX_FINDINGS_SHOWN);
  for (const f of shown) {
    lines.push('');
    lines.push(`${f.severity === 'error' ? '🛑' : '⚠️'} ${f.title}`);
    lines.push(f.detail);
    lines.push(`➡️ ${f.recommendation}`);
  }
  const hidden = report.findings.length - shown.length;
  if (hidden > 0) {
    lines.push('');
    lines.push(
      `…и ещё ${hidden} — полный список в выгрузке JSON (кнопка ниже).`,
    );
  }

  lines.push('');
  if (report.findings.length === 0) {
    lines.push(
      `Проверено ${report.checksRun} ${plural(report.checksRun, ['пункт', 'пункта', 'пунктов'])}: ` +
        'дневной тик и сторож, кривая стратегии, предохранители, равновесие портфеля, ' +
        'исполнение ордеров, расписание ребаланса, настройки стратегии и банк.',
    );
  } else {
    lines.push(
      `Проверено ${report.checksRun} ${plural(report.checksRun, ['пункт', 'пункта', 'пунктов'])}. ` +
        'Кнопка ниже соберёт JSON только по найденным проблемам — пришлите этот файл на разбор.',
    );
  }
  return lines.join('\n');
}

/** Подпись к файлу выгрузки: что внутри и за какой период. */
export function formatExportCaption(p: {
  errors: number;
  warns: number;
  sinceMs: number | null;
  rowCounts: Array<{ section: string; count: number }>;
}): string {
  const period = p.sinceMs == null ? 'за всё время' : `с ${dayStr(p.sinceMs)}`;
  const rows = p.rowCounts
    .filter((r) => r.count > 0)
    .map((r) => `${r.section}: ${r.count}`)
    .join(', ');
  return [
    `Выгрузка по проблемам ${period}.`,
    `Находок: ${p.errors} ${plural(p.errors, ['ошибка', 'ошибки', 'ошибок'])}, ` +
      `${p.warns} ${plural(p.warns, ['предупреждение', 'предупреждения', 'предупреждений'])}.`,
    rows
      ? `Данные — ${rows}.`
      : 'Данных за период нет — только описание находок.',
  ].join('\n');
}
