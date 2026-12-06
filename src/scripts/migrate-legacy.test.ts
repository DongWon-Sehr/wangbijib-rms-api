import { describe, expect, it } from 'vitest';
import { clean, normalizePhone, parseAmount, parseCsv, parseLegacyDateTime, toSlotTime } from './migrate-legacy-lib.js';

describe('toSlotTime', () => {
  it.each([
    ['18:08:00', '18:00:00'],
    ['18:15:00', '18:00:00'],
    ['19:58:59', '19:00:00'],
    ['18:10:00', '18:10:00'],
    ['18:30:15', '18:30:00'],
  ])('%s -> %s', (t, slot) => expect(toSlotTime(t)).toBe(slot));
});

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, embedded newlines, CRLF and BOM', () => {
    expect(parseCsv('﻿a,b\r\n"x, ""y""","line1\nline2"\r\n,\n')).toEqual([
      ['a', 'b'],
      ['x, "y"', 'line1\nline2'],
      ['', ''],
    ]);
  });
});

describe('parseLegacyDateTime', () => {
  it.each([
    ['2025-03-01 18:30:00', '2025-03-01', '18:30:00'],
    ['2025-03-01T09:05', '2025-03-01', '09:05:00'],
    ['2025. 3. 1 오후 6:30:00', '2025-03-01', '18:30:00'],
    ['2025. 3. 1 오전 12:10:00', '2025-03-01', '00:10:00'],
    ['3/1/2025 18:30:00', '2025-03-01', '18:30:00'],
    ['3/1/2025 6:30:00 PM', '2025-03-01', '18:30:00'],
    ["'2025-03-01", '2025-03-01', null],
  ])('%s', (raw, date, time) => {
    expect(parseLegacyDateTime(raw)).toEqual({ date, time });
  });

  it.each(['', 'not a date', '2025-02-30 10:00:00', '2025-03-01 24:00:00', '3/1/2025 13:00:00 PM', '45678.5'])(
    'rejects %j',
    (raw) => {
      expect(parseLegacyDateTime(raw)).toBeNull();
    },
  );
});

describe('normalizePhone', () => {
  it.each([
    ["'+82 10-1234-5678", '+821012345678', 'KR'],
    ["'14155550199", '+14155550199', 'US'],
    ['+1 (604) 555-0100', '+16045550100', 'CA'],
  ])('%s -> E.164', (raw, phone, country) => {
    expect(normalizePhone(raw)).toEqual({ phone, country, parsed: true });
  });

  it('keeps digits only when unparseable', () => {
    expect(normalizePhone("'12-34")).toEqual({ phone: '1234', country: 'UNKNOWN', parsed: false });
    expect(normalizePhone('')).toEqual({ phone: '', country: 'UNKNOWN', parsed: false });
  });
});

describe('parseAmount / clean', () => {
  it('parses currency strings', () => {
    expect(parseAmount('$100.00')).toBe(100);
    expect(parseAmount('150,000')).toBe(150000);
    expect(parseAmount('')).toBe(0);
    expect(parseAmount('USD 12.345')).toBe(12.35);
    expect(parseAmount('-5')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
  });

  it('strips one leading apostrophe and trims', () => {
    expect(clean("'  note ")).toBe('note');
    expect(clean("it's")).toBe("it's");
  });
});
