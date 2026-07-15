import { parseDecision } from './deepseek.service';

/**
 * JSON-mode DeepSeek штатно умеет отдать пустой content и оборвать JSON по
 * max_tokens (см. deepseek_parse_failed в логах). Парсер обязан в этих случаях
 * вернуть null — тогда вход блокируется fail-closed, а не проходит с мусорным
 * решением. Обратное (проглотить битый ответ) на боевом счёте стоит денег.
 */
describe('parseDecision', () => {
  it('разбирает валидный JSON', () => {
    const r = parseDecision(
      '{"action":"BUY","confidence":72,"reason":"флагов нет","flags":[],"news":"фон спокойный"}',
    );
    expect(r).not.toBeNull();
    expect(r?.action).toBe('BUY');
    expect(r?.confidence).toBe(72);
    expect(r?.reason).toBe('флагов нет');
    expect(r?.news).toBe('фон спокойный');
  });

  it('вытаскивает JSON из текста вокруг (markdown-обёртка)', () => {
    const r = parseDecision(
      'Вот моё решение:\n```json\n{"action":"SKIP","confidence":80,"reason":"флаги 2,4","flags":[2,4]}\n```\nГотово.',
    );
    expect(r?.action).toBe('SKIP');
    expect(r?.confidence).toBe(80);
    expect(r?.flags).toEqual([2, 4]);
  });

  it('пустая строка → null (fail-closed)', () => {
    expect(parseDecision('')).toBeNull();
  });

  it('обрезанный по max_tokens JSON → null', () => {
    expect(
      parseDecision('{"action":"BUY","confidence":72,"reason":"фла'),
    ).toBeNull();
  });

  it('текст без JSON → null', () => {
    expect(parseDecision('Я не могу дать однозначный ответ.')).toBeNull();
  });

  it('невалидный action → null, а не «наугад BUY»', () => {
    expect(
      parseDecision('{"action":"MAYBE","confidence":70,"reason":"x"}'),
    ).toBeNull();
    expect(
      parseDecision('{"action":"buy","confidence":70,"reason":"x"}'),
    ).toBeNull();
  });

  it('отсутствующий confidence → null', () => {
    expect(parseDecision('{"action":"BUY","reason":"x"}')).toBeNull();
  });

  it('confidence зажимается в 0..100', () => {
    expect(
      parseDecision('{"action":"BUY","confidence":140,"reason":"x"}')
        ?.confidence,
    ).toBe(100);
    expect(
      parseDecision('{"action":"SKIP","confidence":-20,"reason":"x"}')
        ?.confidence,
    ).toBe(0);
  });

  it('confidence словом приводится к шкале', () => {
    expect(
      parseDecision('{"action":"BUY","confidence":"high","reason":"x"}')
        ?.confidence,
    ).toBe(85);
    expect(
      parseDecision('{"action":"BUY","confidence":"70%","reason":"x"}')
        ?.confidence,
    ).toBe(70);
  });

  it('мусорные flags не роняют разбор решения', () => {
    const r = parseDecision(
      '{"action":"SKIP","confidence":70,"reason":"x","flags":"не массив"}',
    );
    expect(r?.action).toBe('SKIP');
    expect(r?.flags).toBeNull();
  });

  it('flags фильтруются: только целые 1..20', () => {
    const r = parseDecision(
      '{"action":"SKIP","confidence":70,"reason":"x","flags":[2,"4",0,99,1.5]}',
    );
    expect(r?.flags).toEqual([2, 4]);
  });

  it('пустой reason подменяется заглушкой, а не роняет разбор', () => {
    const r = parseDecision('{"action":"BUY","confidence":65,"reason":""}');
    expect(r?.action).toBe('BUY');
    expect(r?.reason).toBe('no reason');
  });

  // P2-3: опциональные множители ATR.
  it('множители ATR отсутствуют → null-поля, решение живо', () => {
    const r = parseDecision(
      '{"action":"BUY","confidence":70,"reason":"x","flags":[]}',
    );
    expect(r?.action).toBe('BUY');
    expect(r?.slAtrMult).toBeNull();
    expect(r?.tp1AtrMult).toBeNull();
    expect(r?.tp2AtrMult).toBeNull();
  });

  it('валидные множители парсятся', () => {
    const r = parseDecision(
      '{"action":"BUY","confidence":75,"reason":"x","slAtrMult":2,"tp1AtrMult":3,"tp2AtrMult":4.5}',
    );
    expect(r?.slAtrMult).toBe(2);
    expect(r?.tp1AtrMult).toBe(3);
    expect(r?.tp2AtrMult).toBe(4.5);
  });

  it('мусорные/нулевые множители → null, решение не падает', () => {
    const r = parseDecision(
      '{"action":"BUY","confidence":75,"reason":"x","slAtrMult":"abc","tp1AtrMult":0,"tp2AtrMult":null}',
    );
    expect(r?.action).toBe('BUY');
    expect(r?.slAtrMult).toBeNull();
    expect(r?.tp1AtrMult).toBeNull();
    expect(r?.tp2AtrMult).toBeNull();
  });
});
