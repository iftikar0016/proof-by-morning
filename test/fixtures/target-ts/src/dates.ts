/** Return a new date `n` days after `date` (UTC calendar days). `n` may be negative. */
export function addDays(date: Date, n: number): Date {
  const year = date.getUTCFullYear();
  let month = date.getUTCMonth();
  let day = date.getUTCDate() + n;
  while (day > 30) {
    day -= 30;
    month += 1;
  }
  return new Date(Date.UTC(year, month, day));
}
