import { expect, it } from 'vitest';
import { generateSlotTimes } from './policy.js';

const day = (openTime: string, closeTime: string, isClosed = false) => ({ isClosed, openTime, closeTime });

it('generates 58 ten-minute slots for 11:30-21:00', () => {
  const slots = generateSlotTimes(Array(7).fill(day('11:30:00', '21:00:00')));
  expect(slots).toHaveLength(58);
  expect(slots[0]).toBe('11:30:00');
  expect(slots.at(-1)).toBe('21:00:00');
});

it('spans the earliest open and latest close across the week, ignoring closed days', () => {
  const week = [day('17:00:00', '21:00:00'), day('11:30:00', '20:00:00'), day('09:00:00', '23:00:00', true)];
  const slots = generateSlotTimes(week);
  expect(slots[0]).toBe('11:30:00');
  expect(slots.at(-1)).toBe('21:00:00');
});

it('returns no slots when every day is closed', () => {
  expect(generateSlotTimes([day('11:30:00', '21:00:00', true)])).toEqual([]);
});
