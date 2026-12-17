// The clock port, as in docs/SPEC.md section 4.2.
export interface ClockPort {
  now(): Date;
}

export const systemClockPort: ClockPort = { now: () => new Date() };
