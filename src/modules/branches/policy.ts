export interface DayHours {
  isClosed: boolean;
  openTime: string; // HH:MM:SS
  closeTime: string;
}

const toMinutes = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return h! * 60 + m!;
};
const toTime = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;

// Branch slot list: every 10 minutes from the earliest open_time to the latest close_time (data-model.md 6).
export function generateSlotTimes(week: DayHours[]): string[] {
  const open = week.filter((d) => !d.isClosed);
  if (!open.length) return [];
  const start = Math.min(...open.map((d) => toMinutes(d.openTime)));
  const end = Math.max(...open.map((d) => toMinutes(d.closeTime)));
  const first = Math.ceil(start / 10) * 10;
  const times: string[] = [];
  for (let m = first; m <= end; m += 10) times.push(toTime(m));
  return times;
}
