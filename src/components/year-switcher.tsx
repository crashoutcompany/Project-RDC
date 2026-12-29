import Link from "next/link";
import { cn } from "@/lib/utils";
import { yearLabel, type YearFilter } from "@/lib/year-filter";

/**
 * "All time" plus one link per year. Each link carries `?year=` so the view
 * is shareable; the page does the filtering on the server.
 */
export function YearSwitcher({
  years,
  selected,
  pathname,
  className,
}: {
  years: number[];
  selected: YearFilter;
  pathname: string;
  className?: string;
}) {
  const options: YearFilter[] = [null, ...years];
  return (
    <nav
      aria-label="Year"
      data-testid="year-switcher"
      className={cn("flex flex-wrap gap-2", className)}
    >
      {options.map((year) => {
        const active = year === selected;
        return (
          <Link
            key={year ?? "all"}
            href={year === null ? pathname : `${pathname}?year=${year}`}
            scroll={false}
            aria-current={active ? "page" : undefined}
            className={cn(
              "ac-label border-2 px-3 py-1.5 transition-colors",
              active
                ? "border-ac-gold bg-ac-gold text-ac-ink"
                : "border-ac-cream/40 text-ac-cream/80 hover:border-ac-cream",
            )}
          >
            {yearLabel(year)}
          </Link>
        );
      })}
    </nav>
  );
}
