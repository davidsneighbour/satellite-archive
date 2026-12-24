import { UsageError } from "./errors.ts";

const DAY_MS = 86_400_000;

/** A half-open period: the start is part of it, the end is not. */
export interface Period {
  start: Date;
  end: Date;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

export function parseDay(value: string, option: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new UsageError(`${option}: use a valid date in the form YYYY-MM-DD`);
  }
  return date;
}

/** Splits a period at the start of each UTC month. */
export function monthlyWindows({ start, end }: Period): Period[] {
  const windows: Period[] = [];
  let from = start;
  while (from < end) {
    const nextMonth = new Date(
      Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1),
    );
    const to = nextMonth < end ? nextMonth : end;
    windows.push({ start: from, end: to });
    from = to;
  }
  return windows;
}
