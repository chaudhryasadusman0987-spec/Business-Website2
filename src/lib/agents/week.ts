// Week maths for the agents, in Australia/Brisbane time. Brisbane is UTC+10
// all year (Queensland has no daylight saving), so a fixed offset is exact.

const OFFSET_MS = 10 * 3600_000
export const DAY_MS = 24 * 3600_000

export interface Week {
  /** Monday 00:00 Brisbane. */
  start: Date
  /** Sunday 23:59:59.999 Brisbane. */
  end: Date
  /** The Monday as "YYYY-MM-DD" — the agent_reports.week_start key. */
  startDate: string
}

/** startLocal = Monday 00:00 Brisbane, expressed as if it were UTC. */
function weekFromLocal(startLocal: number): Week {
  const start = new Date(startLocal - OFFSET_MS)
  return {
    start,
    end: new Date(start.getTime() + 7 * DAY_MS - 1),
    startDate: new Date(startLocal).toISOString().slice(0, 10),
  }
}

/** The last full Monday–Sunday week before `now`. */
export function previousWeek(now: Date = new Date()): Week {
  const local = new Date(now.getTime() + OFFSET_MS) // UTC fields = Brisbane clock
  const sinceMonday = (local.getUTCDay() + 6) % 7
  const thisMonday = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - sinceMonday,
  )
  return weekFromLocal(thisMonday - 7 * DAY_MS)
}

/** The week starting on a given Monday ("YYYY-MM-DD"), or null if it isn't one. */
export function weekStarting(startDate: string): Week | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null
  const local = Date.parse(`${startDate}T00:00:00Z`)
  if (Number.isNaN(local) || new Date(local).getUTCDay() !== 1) return null
  return weekFromLocal(local)
}

/** The week before this one. */
export function priorWeek(w: Week): Week {
  return weekFromLocal(Date.parse(`${w.startDate}T00:00:00Z`) - 7 * DAY_MS)
}

/** A moment as a Brisbane calendar date, "YYYY-MM-DD". */
export function brisbaneDate(d: Date | string | number): string {
  return new Date(new Date(d).getTime() + OFFSET_MS).toISOString().slice(0, 10)
}

/** Whole days from date a to date b (both "YYYY-MM-DD"); negative if b is earlier. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS)
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Mon 23 Nov" for a "YYYY-MM-DD". Built by hand: en-AU adds a comma. */
export function weekLabel(startDate: string): string {
  const d = new Date(`${startDate}T00:00:00Z`)
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

/** Cents-safe AUD rounding for facts. */
export function money(n: number): number {
  return Math.round(n * 100) / 100
}

/** "$1,234.50" */
export function aud(n: number): string {
  return `$${n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}
