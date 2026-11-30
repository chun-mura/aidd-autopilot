/**
 * A five-field cron expression (minute hour day month weekday), always evaluated in UTC. Only numbers, `*`,
 * ranges `a-b`, lists `a,b`, and steps `*\/n` and `a-b/n` are accepted: no names, no `@daily`, no `L`/`W`/`#`,
 * no seconds field. When both day and weekday are restricted, a time matches when either does (POSIX cron).
 */
export interface CronSchedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  /** Empty when the field is `*`. */
  days: ReadonlySet<number>;
  /** Empty when the field is `*`. */
  months: ReadonlySet<number>;
  /** Empty when the field is `*`. 0 is Sunday. */
  weekdays: ReadonlySet<number>;
}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 6 },
] as const;

/** Throws an Error that names the offending field for anything outside the subset above. */
export function parseCron(expression: string): CronSchedule {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron must have five fields (minute hour day month weekday): ${JSON.stringify(expression)}`);
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]!));
  return {
    minutes: minutes!.values,
    hours: hours!.values,
    days: days!.star ? new Set() : days!.values,
    months: months!.star ? new Set() : months!.values,
    weekdays: weekdays!.star ? new Set() : weekdays!.values,
  };
}

function parseField(text: string, field: (typeof FIELDS)[number]): { star: boolean; values: ReadonlySet<number> } {
  if (text === "*") return { star: true, values: range(field.min, field.max, 1) };
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(item);
    if (match === null) throw new Error(`cron ${field.name} field is invalid: ${JSON.stringify(text)}`);
    const step = match[4] === undefined ? 1 : Number(match[4]);
    if (step < 1) throw new Error(`cron ${field.name} step must be at least 1: ${JSON.stringify(text)}`);
    let low: number = field.min;
    let high: number = field.max;
    if (match[1] !== "*") {
      low = Number(match[2]);
      // A single number with a step (5/10) is not part of the subset; a range or * is needed.
      if (match[3] === undefined && match[4] !== undefined) throw new Error(`cron ${field.name} step needs * or a range: ${JSON.stringify(text)}`);
      high = match[3] === undefined ? low : Number(match[3]);
    }
    if (low < field.min || high > field.max) throw new Error(`cron ${field.name} value is out of range ${field.min}-${field.max}: ${JSON.stringify(text)}`);
    if (low > high) throw new Error(`cron ${field.name} range is reversed: ${JSON.stringify(text)}`);
    for (const value of range(low, high, step)) values.add(value);
  }
  return { star: false, values: new Set([...values].sort((first, second) => first - second)) };
}

function range(low: number, high: number, step: number): Set<number> {
  const values = new Set<number>();
  for (let value = low; value <= high; value += step) values.add(value);
  return values;
}

/** Eight years cover every leap-day schedule. An expression with no slot in that span never matches. */
const SEARCH_DAYS = 8 * 366;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The latest scheduled minute at or before `at` (seconds ignored), or undefined when none exists. */
export function latestSlotAtOrBefore(schedule: CronSchedule, at: Date): Date | undefined {
  const limit = Math.floor(at.getTime() / 60_000) * 60_000;
  const startOfDay = Math.floor(limit / DAY_MS) * DAY_MS;
  for (let index = 0; index <= SEARCH_DAYS; index += 1) {
    const day = new Date(startOfDay - index * DAY_MS);
    if (!dayMatches(schedule, day)) continue;
    const hours = [...schedule.hours].reverse();
    const minutes = [...schedule.minutes].reverse();
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = day.getTime() + hour * 3_600_000 + minute * 60_000;
        if (candidate <= limit) return new Date(candidate);
      }
    }
  }
  return undefined;
}

function dayMatches(schedule: CronSchedule, day: Date): boolean {
  if (schedule.months.size > 0 && !schedule.months.has(day.getUTCMonth() + 1)) return false;
  const dayRestricted = schedule.days.size > 0;
  const weekdayRestricted = schedule.weekdays.size > 0;
  const dayOk = schedule.days.has(day.getUTCDate());
  const weekdayOk = schedule.weekdays.has(day.getUTCDay());
  if (dayRestricted && weekdayRestricted) return dayOk || weekdayOk;
  if (dayRestricted) return dayOk;
  if (weekdayRestricted) return weekdayOk;
  return true;
}
