/**
 * Форматирование отчётов momentum-стратегии для Telegram. Чистые функции без IO:
 * данные собирает TelegramService, здесь только текст — так отчёт можно
 * проверить тестами, не поднимая ни биржу, ни БД.
 */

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
  inMarket: boolean;
  equityUsdt: number | null;
  equityMa: number | null;
  peakEquityUsdt: number | null;
  drawdownPercent: number | null;
  netContributedUsdt: number;
  realizedPnlUsdt: number;
  nextRebalanceAt: Date | null;
  executionMode: string;
  positions: ReportPosition[];
  now?: Date;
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
  const longNotional = sum(longs.map((x) => x.notionalUsdt));
  const shortNotional = sum(shorts.map((x) => x.notionalUsdt));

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
    `📈 Прибыль: ${signed(pnl)} USDT${pnlPct != null ? ` (${signed(pnlPct)}%)` : ''} · реализовано ${signed(p.realizedPnlUsdt)}`,
  );
  if (p.peakEquityUsdt != null && p.drawdownPercent != null) {
    lines.push(
      `📉 Просадка: ${fmtNum(p.drawdownPercent, 1)}% от пика ${fmt(p.peakEquityUsdt)}`,
    );
  }

  lines.push('');
  lines.push(
    `🛡 Crash-фильтр: ${p.inMarket ? 'в рынке' : 'в кэше'}` +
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
        `${fmt(pos.notionalUsdt)} USDT · ${pnlPos == null ? 'PnL н/д' : `${signed(pnlPos)} USDT`}`,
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

function fmtDate(d: Date | null): string {
  if (d == null) return 'н/д';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
