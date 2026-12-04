import type { ClockPort } from '../../ports/clock.port.js';

export class FixedClockAdapter implements ClockPort {
  private current: Date;

  constructor(initial: Date | string) {
    this.current = new Date(initial);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(next: Date | string): void {
    this.current = new Date(next);
  }
}
