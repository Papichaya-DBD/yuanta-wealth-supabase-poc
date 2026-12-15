// Yearly issues (e.g. the 2027 outlook) live in the monthly_* tables with
// week_slug/path "2027-yearly[-topic]" and dates 2027-01-01 to 2027-12-31.
// Their slug isn't a date, so anything that read the month from the slug or
// sorted issues by slug must ask here instead (2026-12-15).

type Row = { week_slug?: string | null; week_start_date?: string | null; week_end_date?: string | null } | null | undefined;

export const YEARLY_CHIP_COLOR = "#9A7B4F";

export function isYearlySlug(slug?: string | null): boolean {
  return /^\d{4}-yearly(-|$)/.test(slug || "");
}

// A whole calendar year (Jan 1 to Dec 31 of the same year), or a yearly slug.
export function isYearly(row: Row): boolean {
  if (!row) return false;
  if (isYearlySlug(row.week_slug)) return true;
  const s = row.week_start_date || "";
  const e = row.week_end_date || "";
  return /^\d{4}-01-01/.test(s) && e.startsWith(s.slice(0, 4) + "-12-31");
}

// "ปี 2570" for 2027-yearly / a 2027 row.
export function thaiYearLabel(slugOrDate?: string | null): string {
  const y = parseInt((slugOrDate || "").slice(0, 4), 10);
  return Number.isFinite(y) ? "ปี " + (y + 543) : "";
}

// Sort key for "newest issue first": the period's start date, not the slug
// ("2027-yearly" would sort after every 2027-MM-DD slug).
export function periodKey(row: Row): string {
  return row?.week_start_date || row?.week_slug || "";
}
