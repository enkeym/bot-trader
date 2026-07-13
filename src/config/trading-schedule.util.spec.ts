import {
  isWithinTradingScheduleMsk,
  nextWindowOpenMsk,
  parseTradingDaysUtc,
  parseTradingWindowUtc,
} from './trading-schedule.util';

/** МСК = UTC+3: 09:00 МСК — это 06:00 UTC. */
const win = parseTradingWindowUtc('09:00-23:00');

describe('isWithinTradingScheduleMsk', () => {
  it('дневное окно МСК: внутри и снаружи', () => {
    // 12:00 МСК = 09:00 UTC — внутри
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T09:00:00Z'), win, null),
    ).toBe(true);
    // 03:00 МСК = 00:00 UTC — ночь, снаружи
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T00:00:00Z'), win, null),
    ).toBe(false);
  });

  it('границы окна включительны', () => {
    // 09:00 МСК = 06:00 UTC
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T06:00:00Z'), win, null),
    ).toBe(true);
    // 23:00 МСК = 20:00 UTC
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T20:00:00Z'), win, null),
    ).toBe(true);
    // 23:01 МСК = 20:01 UTC — уже вне
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T20:01:00Z'), win, null),
    ).toBe(false);
  });

  it('окно через полночь МСК', () => {
    const night = parseTradingWindowUtc('22:00-02:00');
    // 23:00 МСК = 20:00 UTC — внутри
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T20:00:00Z'), night, null),
    ).toBe(true);
    // 01:00 МСК = 22:00 UTC пред. суток — внутри
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T22:00:00Z'), night, null),
    ).toBe(true);
    // 12:00 МСК = 09:00 UTC — снаружи
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T09:00:00Z'), night, null),
    ).toBe(false);
  });

  it('дни недели считаются по МСК, а не по UTC', () => {
    const monFri = parseTradingDaysUtc('1-5');
    // 2026-07-13 — понедельник. 00:30 МСК пн = 21:30 UTC вс.
    // По МСК это уже рабочий день, по UTC — ещё выходной.
    const utcSunNight = new Date('2026-07-12T21:30:00Z');
    expect(isWithinTradingScheduleMsk(utcSunNight, null, monFri)).toBe(true);
  });

  it('пустое окно = без ограничений', () => {
    expect(
      isWithinTradingScheduleMsk(new Date('2026-07-13T03:00:00Z'), null, null),
    ).toBe(true);
  });
});

describe('nextWindowOpenMsk', () => {
  it('возвращает ближайшее открытие окна', () => {
    // 02:00 МСК (23:00 UTC пред. дня) → откроется в 09:00 МСК = 06:00 UTC
    const open = nextWindowOpenMsk(new Date('2026-07-12T23:00:00Z'), win);
    expect(open?.toISOString()).toBe('2026-07-13T06:00:00.000Z');
  });

  it('после закрытия окна указывает на следующий день', () => {
    // 21:00 UTC = 00:00 МСК следующих суток → открытие 09:00 МСК = 06:00 UTC
    const open = nextWindowOpenMsk(new Date('2026-07-13T21:00:00Z'), win);
    expect(open?.toISOString()).toBe('2026-07-14T06:00:00.000Z');
  });

  it('без окна — null', () => {
    expect(nextWindowOpenMsk(new Date(), null)).toBeNull();
  });
});
