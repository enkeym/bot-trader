/**
 * Форматирование отчётов momentum-стратегии для Telegram. Чистые функции без IO:
 * данные собирает TelegramService, здесь только текст — так отчёт можно
 * проверить тестами, не поднимая ни биржу, ни БД.
 */

import type { CapitalLastFlow } from '../capital/capital-ledger.util';

/** Открытая нога портфеля с оценкой бумажного PnL. */
export interface ReportPosition {
  symbol: string;
  /** Строка, а не union: приходит прямо из БД, где это text-колонка. */
  side: string;
  contracts: number;
  entryPrice: number;
  notionalUsdt: number;
  /** null — марк-цена недоступна, PnL не оценивается (а не считается нулём). */
  markPrice: number | null;
}

export interface PortfolioReportInput {
  state: 'ON' | 'OFF' | 'BLOCKED';
  blockReason: string | null;
  /** Сводка: в рынке хотя бы один транш (HR-M12 п.4). */
  inMarket: boolean;
  /** Сколько траншей в рынке по своим кривым из `tranches`; при `tranches = 1` — прежний текст «в рынке / в кэше». */
  lanesInMarket: number;
  tranches: number;
  equityUsdt: number | null;
  equityMa: number | null;
  peakEquityUsdt: number | null;
  drawdownPercent: number | null;
  netContributedUsdt: number;
  /** `CapitalSummary.lastFlow` — от него строка «с пополнения / с вывода». */
  lastFlow: CapitalLastFlow | null;
  realizedPnlUsdt: number;
  nextRebalanceAt: Date | null;
  executionMode: string;
  positions: ReportPosition[];
  now?: Date;
}

/** Вход для отчёта `/withdraw`: банк, пик, минимум и лимит просадки breaker'а. */
export interface WithdrawalReportInput {
  equityUsdt: number | null;
  peakEquityUsdt: number | null;
  /** `MomentumAutoTradeService.minWorkingBankUsdt` — ниже портфель не строится (docs/STRATEGY.md §1). */
  minWorkingBankUsdt: number;
  /** `MOM_MAX_EQUITY_DRAWDOWN_PCT`; 0 = гейт выключен (HR-1). */
  maxDrawdownPercent: number;
  /** Тот же % просадки по TWR, что видит circuit breaker (`autoTrade.getStatus().drawdownPercent`); > 0 = в просадке, вывод не рекомендуется. */
  drawdownPercent: number | null;
  /** `CapitalSummary.withdrawalsUsdt` — сколько уже выведено с первой записи банка. */
  totalWithdrawnUsdt: number;
  /** `CapitalSummary.netContributedUsdt` — вложено − выведено; база для расчёта чистой прибыли (capitalPnl). */
  netContributedUsdt: number;
}

/** Закрытая позиция для истории. */
export interface ReportClosedPosition {
  symbol: string;
  side: string;
  closedAt: Date | null;
  realizedPnlUsdt: number | null;
  notionalUsdt: number;
}

export interface HistoryReportInput {
  closed: ReportClosedPosition[];
  rebalances: Array<{
    ts: Date;
    longs: number;
    shorts: number;
    orders: number;
    executionMode: string;
  }>;
  now?: Date;
}

/** Бумажный PnL ноги: notional × (mark/entry − 1) × направление. */
export function positionPnlUsdt(p: ReportPosition): number | null {
  if (p.markPrice == null || !(p.markPrice > 0) || !(p.entryPrice > 0)) {
    return null;
  }
  const dir = p.side === 'short' ? -1 : 1;
  return p.notionalUsdt * (p.markPrice / p.entryPrice - 1) * dir;
}

/**
 * Прибыль от банка, введённого при последнем пополнении или выводе. Общая
 * прибыль тянет убыток, накопленный до пополнения: банк 6062 после «сделай
 * 6000» при общей −14 читается как ошибка, хотя с пополнения это +62.
 */
function sinceLastFlowLine(
  equityUsdt: number | null,
  lastFlow: CapitalLastFlow | null,
): string | null {
  if (equityUsdt == null || lastFlow == null || !(lastFlow.bankUsdt > 0)) {
    return null;
  }
  const pnl = equityUsdt - lastFlow.bankUsdt;
  const pct = (pnl / lastFlow.bankUsdt) * 100;
  const what = lastFlow.kind === 'deposit' ? 'пополнения' : 'вывода';
  return (
    `   ↳ с ${what} ${lastFlow.at.toISOString().slice(0, 10)} (банк ${fmt(lastFlow.bankUsdt)}): ` +
    `${pnlDot(pnl)}${signed(pnl)} USDT (${signed(pct)}%)`
  );
}

/**
 * Нога в текущих деньгах: notional × mark/entry. `notionalUsdt` из БД — по
 * средней цене входа, а транши докупают и режут ноги частично, не открывая
 * заново: ноги, набранные неделями раньше, по цене входа расходятся с
 * рынком, и перекос по ним показывает дрейф цен, а не нарушение нейтральности.
 * Ребаланс выравнивает ноги по текущей цене — так же их и сравниваем. Без
 * марк-цены — цена входа, другой оценки нет.
 */
function markNotionalUsdt(p: ReportPosition): number {
  if (p.markPrice == null || !(p.markPrice > 0) || !(p.entryPrice > 0)) {
    return p.notionalUsdt;
  }
  return p.notionalUsdt * (p.markPrice / p.entryPrice);
}

/**
 * Главный экран `/stats`: состояние, банк, портфель. Порядок блоков — от
 * «работает ли бот» к деталям: при взгляде на экран первым должен читаться
 * ответ на вопрос «всё ли в порядке».
 */
export function formatPortfolioReport(p: PortfolioReportInput): string {
  const lines: string[] = [];
  lines.push(stateLine(p));

  // Долларная нейтральность — не косметика, а источник низкой корреляции
  // (HR-M3). Перекос между ногами показываем явно, чтобы он не прошёл незаметно.
  const longs = p.positions.filter((x) => x.side === 'long');
  const shorts = p.positions.filter((x) => x.side === 'short');
  const longNotional = sum(longs.map(markNotionalUsdt));
  const shortNotional = sum(shorts.map(markNotionalUsdt));

  lines.push('');
  lines.push(
    `💰 Банк: ${fmt(p.equityUsdt)} USDT · вложено ${fmt(p.netContributedUsdt)}`,
  );
  const pnl = p.equityUsdt != null ? p.equityUsdt - p.netContributedUsdt : null;
  const pnlPct =
    pnl != null && p.netContributedUsdt > 0
      ? (pnl / p.netContributedUsdt) * 100
      : null;
  lines.push(
    `📈 Прибыль: ${pnlDot(pnl)}${signed(pnl)} USDT${pnlPct != null ? ` (${signed(pnlPct)}%)` : ''} · реализовано ${signed(p.realizedPnlUsdt)}`,
  );
  const sinceFlow = sinceLastFlowLine(p.equityUsdt, p.lastFlow);
  if (sinceFlow) lines.push(sinceFlow);
  if (p.peakEquityUsdt != null && p.drawdownPercent != null) {
    lines.push(
      `📉 Просадка: ${fmtNum(p.drawdownPercent, 1)}% от пика ${fmt(p.peakEquityUsdt)}`,
    );
  }

  lines.push('');
  lines.push(
    `🛡 Crash-фильтр: ${filterState(p)}` +
      (p.equityMa != null ? ` · SMA эквити ${fmt(p.equityMa)}` : ''),
  );
  lines.push(`🔁 Ребаланс: ${rebalanceEta(p.nextRebalanceAt, p.now)}`);
  lines.push(`⚙️ Режим исполнения: ${p.executionMode}`);

  lines.push('');
  if (p.positions.length === 0) {
    lines.push('📦 Позиций нет.');
    return lines.join('\n');
  }

  lines.push(
    `📦 Портфель: ${longs.length} лонг / ${shorts.length} шорт · ` +
      `${fmt(longNotional)} vs ${fmt(shortNotional)} USDT${neutralityNote(longNotional, shortNotional)}`,
  );
  for (const pos of [...longs, ...shorts]) {
    const pnlPos = positionPnlUsdt(pos);
    lines.push(
      `  ${pos.side === 'short' ? '🔻' : '🔺'} ${pos.symbol} · ${fmtNum(pos.contracts, 0)} конт. · ` +
        `${fmt(markNotionalUsdt(pos))} USDT · ${pnlPos == null ? 'PnL н/д' : `${pnlDot(pnlPos)}${signed(pnlPos)} USDT`}`,
    );
  }
  return lines.join('\n');
}

/** `/history`: закрытые позиции и последние ребалансы. */
export function formatHistoryReport(p: HistoryReportInput): string {
  const lines: string[] = [];
  if (p.closed.length === 0) {
    lines.push('📜 Закрытых позиций пока нет.');
  } else {
    const total = sum(p.closed.map((c) => c.realizedPnlUsdt ?? 0));
    const wins = p.closed.filter((c) => (c.realizedPnlUsdt ?? 0) > 0).length;
    lines.push(
      `📜 Закрыто позиций: ${p.closed.length} · прибыльных ${wins} · итог ${signed(total)} USDT`,
    );
    for (const c of p.closed.slice(-15)) {
      lines.push(
        `  ${c.side === 'short' ? '🔻' : '🔺'} ${c.symbol} · ${fmtDate(c.closedAt)} · ${signed(c.realizedPnlUsdt ?? 0)} USDT`,
      );
    }
  }

  lines.push('');
  if (p.rebalances.length === 0) {
    lines.push('🔁 Ребалансов ещё не было.');
    return lines.join('\n');
  }
  lines.push('🔁 Последние ребалансы:');
  for (const r of p.rebalances.slice(-10)) {
    lines.push(
      `  ${fmtDate(r.ts)} · ${r.longs}L/${r.shorts}S · ордеров ${r.orders} · ${r.executionMode}`,
    );
  }
  return lines.join('\n');
}

/**
 * `/withdraw`: буфер под ожидаемую просадку и остаток, который можно вывести
 * без риска уронить банк ниже минимума, при котором портфель ещё физически
 * строится. Telegram не умеет красить текст — жирный шрифт (HTML `<b>`) + 🟢
 * это ближайший доступный аналог «выделено зелёным» (нужен parse_mode: 'HTML').
 */
export function formatWithdrawalReport(p: WithdrawalReportInput): string {
  const lines: string[] = [];
  lines.push('💸 <b>Доступный вывод</b>');

  if (p.equityUsdt == null) {
    lines.push('');
    lines.push('⚠️ Эквити сейчас недоступна — попробуйте позже.');
    return lines.join('\n');
  }

  // 0 = лимит просадки выключен (HR-1) — делить на ноль нельзя, берём
  // консервативную оценку из бэктеста (docs/STRATEGY.md §7.1: просадка может
  // доходить до 30%), а не притворяемся, что просадок не бывает.
  const drawdownLimitPercent =
    p.maxDrawdownPercent > 0 ? p.maxDrawdownPercent : 30;
  // `minWorkingBankUsdt` — голый математический пол (2×k×минНога/гросс), на
  // котором каждая нога сидит РОВНО на минимуме и держится только пока цена
  // не шевельнётся. docs/STRATEGY.md §1 сам называет его «без запаса» и
  // выводит практический минимум как тот же пол при вдвое консервативном
  // grossExposure (0.5 вместо 1.0) — то есть ×2 от голого пола ($297 → $594,
  // это и есть заявленные «практические $500–600»). Буфер вывода обязан
  // защищать именно этот практический минимум, а не голый пол — иначе вывод
  // может оставить банк ровно на грани, где округление контрактов или
  // движение цены между ребалансами уронит ногу ниже min notional ещё до
  // всякой просадки.
  const practicalMinBankUsdt = p.minWorkingBankUsdt * 2;
  const buffer = practicalMinBankUsdt / (1 - drawdownLimitPercent / 100);
  const safeWithdrawal = Math.max(0, p.equityUsdt - buffer);
  // Заработок сверх вложенного (netContributed, тот же расчёт что capitalPnl):
  // вывод именно этой суммы не трогает тело депозита — рабочий капитал
  // стратегии остаётся на уровне довнесённого, а не сокращается.
  const profitUsdt = Math.max(0, p.equityUsdt - p.netContributedUsdt);
  // Рекомендация — меньшее из двух: нельзя вывести больше, чем позволяет буфер
  // под будущую просадку, и нельзя вывести больше, чем реально заработано.
  const recommendedWithdrawal = Math.min(safeWithdrawal, profitUsdt);
  // Индекс ниже своего пика — сейчас идёт просадка, выводить не время, даже
  // если формально буфер ещё не пробит и SafeWithdrawal больше нуля. Именно по
  // TWR-проценту, а не «эквити < пик»: после пополнения банк в USDT выше
  // любого прежнего пика, хотя стратегия всё ещё в просадке (HR-M7).
  const inDrawdown = p.drawdownPercent != null && p.drawdownPercent > 0;

  lines.push('');
  lines.push(
    `💰 Банк сейчас: ${fmt(p.equityUsdt)} USDT (Буфер ${fmt(buffer)} USDT)`,
  );
  if (p.peakEquityUsdt != null) {
    lines.push(`🏔 Пик банка: ${fmt(p.peakEquityUsdt)} USDT`);
  }
  if (p.drawdownPercent != null) {
    lines.push(
      `📉 Процент просадки: ${fmtNum(p.drawdownPercent, 1)}%${inDrawdown ? ' (ВЫВОД НЕ РЕКОМЕНДУЕТСЯ)' : ''}`,
    );
  }
  lines.push('');
  // В просадке вывод не рекомендован — показывать конкретную сумму («можно
  // вывести») и историю выводов здесь только вводило бы в соблазн вывести
  // именно сейчас, поэтому блок скрывается целиком.
  if (inDrawdown) {
    lines.push(
      'Вывод сейчас не рекомендуется — дождитесь нового максимума банка.',
    );
  } else {
    lines.push(`🛡 Безопасно от просадки: ${fmt(safeWithdrawal)} USDT`);
    lines.push(
      `🌱 Чистая прибыль (без тела депозита): ${fmt(profitUsdt)} USDT`,
    );
    lines.push(
      `🟢 <b>Рекомендуется к выводу: ${fmt(recommendedWithdrawal)} USDT</b>`,
    );
    lines.push(
      `🧾 Выведено всего с начала торговли: ${fmt(p.totalWithdrawnUsdt)} USDT`,
    );
    lines.push('');
    lines.push(
      'Выводите только на новом максимуме банка, не во время просадки. ' +
        'Рекомендованная сумма не трогает вложенное тело депозита.',
    );
  }

  return lines.join('\n');
}

function stateLine(p: PortfolioReportInput): string {
  if (p.state === 'BLOCKED') {
    const why =
      p.blockReason === 'equity_drawdown'
        ? 'просадка эквити превысила лимит'
        : (p.blockReason ?? 'причина не указана');
    return `🛑 Заблокирован: ${why}. Позиции закрыты, новые входы запрещены до ручного снятия.`;
  }
  if (p.state === 'OFF') return '⏹ Автоторговля выключена';
  return p.inMarket
    ? '▶️ Работает · в рынке'
    : '▶️ Работает · фильтр в кэше (позиций нет)';
}

/**
 * Фильтр решает по кривой КАЖДОГО транша (HR-M12), поэтому «в рынке» — это
 * доля: транш в кэше при остальных в рынке — штатное состояние, а не сбой, и
 * портфель в это время меньше полного. Один транш — прежний текст.
 */
function filterState(p: PortfolioReportInput): string {
  if (p.tranches <= 1) return p.inMarket ? 'в рынке' : 'в кэше';
  return p.lanesInMarket > 0
    ? `в рынке ${p.lanesInMarket} из ${p.tranches} траншей`
    : `в кэше (0 из ${p.tranches} траншей)`;
}

/**
 * Перекос ног больше 5% нотионала — портфель уже не долларно-нейтрален
 * (обычно из-за ноги, отброшенной по min notional). Это меняет профиль риска,
 * поэтому пишем прямо в отчёт, а не только в audit.
 */
function neutralityNote(longUsdt: number, shortUsdt: number): string {
  const base = Math.max(longUsdt, shortUsdt);
  if (base <= 0) return '';
  const skew = Math.abs(longUsdt - shortUsdt) / base;
  return skew > 0.05 ? ` ⚠️ перекос ${fmtNum(skew * 100, 1)}%` : '';
}

function rebalanceEta(next: Date | null, now = new Date()): string {
  if (next == null) return 'при следующем тике (ещё не было)';
  const diffMs = next.getTime() - now.getTime();
  if (diffMs <= 0) return 'при следующем тике';
  const days = Math.floor(diffMs / 86_400_000);
  const hours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  return `через ${days > 0 ? `${days} д ` : ''}${hours} ч (${fmtDate(next)})`;
}

function sum(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}

function fmt(n: number | null): string {
  return n == null ? 'н/д' : fmtNum(n, 2);
}

function fmtNum(n: number, digits: number): string {
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function signed(n: number | null): string {
  if (n == null) return 'н/д';
  return `${n >= 0 ? '+' : '−'}${fmtNum(Math.abs(n), 2)}`;
}

/**
 * Telegram не красит обычный текст — 🟢/🔴 перед суммой это ближайший рабочий
 * аналог «зелёного/красного» без parse_mode и HTML-тегов, которых для цвета
 * в Bot API всё равно нет.
 */
function pnlDot(n: number | null): string {
  if (n == null) return '';
  return n >= 0 ? '🟢 ' : '🔴 ';
}

function fmtDate(d: Date | null): string {
  if (d == null) return 'н/д';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
