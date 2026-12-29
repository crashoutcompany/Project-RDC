/** A chosen year, or `null` for "All time". */
export type YearFilter = number | null;

const yearFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  timeZone: "America/New_York",
});

/** The calendar year of a session date, in the zone `formatSessionDate` shows. */
export const yearOf = (date: Date | string) =>
  Number(yearFormat.format(new Date(date)));

/** Every year that has at least one of `dates`, newest first. */
export function yearsOf(dates: (Date | string)[]): number[] {
  return [...new Set(dates.map(yearOf))].sort((a, b) => b - a);
}

/**
 * Reads `?year=` against the years that have sessions. Anything else (empty,
 * repeated, non-numeric, or a year with no sessions) means "All time".
 */
export function parseYear(
  raw: string | string[] | undefined,
  years: number[],
): YearFilter {
  if (typeof raw !== "string" || !/^\d{4}$/.test(raw)) return null;
  const year = Number(raw);
  return years.includes(year) ? year : null;
}

/** Keeps the rows dated in `year`; all of them when `year` is null. */
export function filterByYear<T>(
  rows: T[],
  year: YearFilter,
  dateOf: (row: T) => Date | string = (row) =>
    (row as { date: Date | string }).date,
): T[] {
  if (year === null) return rows;
  return rows.filter((row) => yearOf(dateOf(row)) === year);
}

export const yearLabel = (year: YearFilter) =>
  year === null ? "All time" : String(year);
