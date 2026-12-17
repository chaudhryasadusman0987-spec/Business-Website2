import { NextResponse, type NextRequest } from "next/server"
import { rolesFromRequest, type AdminRole } from "@/lib/admin-auth"
import { SITE_PHONE_LOCAL } from "@/data/site"

// Guards every /api route in one place:
//   1. Admin-only routes require a valid session cookie (see lib/admin-auth).
//   2. Public write endpoints (forms, chat, login) are rate-limited per IP so
//      they can't be used to spam the inbox or run up the Gemini bill.

const BOTH: AdminRole[] = ["admin", "rental"]
const ADMIN: AdminRole[] = ["admin"]
const LEAD_FINDER: AdminRole[] = ["leads"]

// /api/dashboard/update allows both roles here; the route itself limits the
// rental login to vehicle edits.
const PROTECTED: { path: RegExp; methods: string[]; roles: AdminRole[] }[] = [
  { path: /^\/api\/dashboard\/leads$/, methods: ["GET", "POST"], roles: BOTH },
  { path: /^\/api\/leads$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/dashboard\/update$/, methods: ["POST"], roles: BOTH },
  { path: /^\/api\/catalog$/, methods: ["POST"], roles: ADMIN },
  { path: /^\/api\/promo$/, methods: ["POST"], roles: ADMIN },
  { path: /^\/api\/packages$/, methods: ["POST", "DELETE"], roles: ADMIN },
  { path: /^\/api\/db\/setup$/, methods: ["GET", "POST"], roles: ADMIN },
  { path: /^\/api\/agreements$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/agreements\/create$/, methods: ["POST"], roles: BOTH },
  { path: /^\/api\/rental-payment\/agreements$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/rental-payment\/return-vehicle$/, methods: ["POST"], roles: BOTH },
  { path: /^\/api\/rental-payment\/billing$/, methods: ["GET", "POST"], roles: BOTH },
  { path: /^\/api\/rental-admin\/booking-links$/, methods: ["GET", "POST", "DELETE"], roles: BOTH },
  { path: /^\/api\/rental-payment\/negotiate-price$/, methods: ["PATCH"], roles: BOTH },
  // Chargeback protection — rental detail, trusted renters, checklists,
  // stored licence/evidence files and disputes.
  { path: /^\/api\/rental-payment\/agreements\/[\w-]+$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/rental-payment\/trusted$/, methods: ["GET", "POST", "DELETE"], roles: BOTH },
  { path: /^\/api\/rental-evidence(\/photo)?$/, methods: ["POST"], roles: BOTH },
  { path: /^\/api\/rental-files\/[\w-]+$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/disputes$/, methods: ["GET"], roles: BOTH },
  { path: /^\/api\/disputes\/[\w-]+\/(build|submit)$/, methods: ["POST"], roles: BOTH },
  // Accident claims / Insurance Access Fee — report, review, approve & charge, waive.
  { path: /^\/api\/accident-claims$/, methods: ["GET", "POST"], roles: BOTH },
  { path: /^\/api\/accident-claims\/[\w-]+$/, methods: ["GET", "POST"], roles: BOTH },
  // Lead finder (prospecting) — its own separate login (LEAD_FINDER_PASSWORD),
  // the dashboard logins do not open it.
  { path: /^\/api\/lead-finder\/(search|saved)$/, methods: ["GET", "POST", "DELETE"], roles: LEAD_FINDER },
  // Weekly AI agents — finance data, so admin only (not the rental login).
  // The Vercel cron's CRON_SECRET request is let through in needsAdmin().
  { path: /^\/api\/agents(\/.*)?$/, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], roles: ADMIN },
]

/** Vercel cron calls carry `Authorization: Bearer ${CRON_SECRET}`. */
function isCronRequest(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  return Boolean(secret) && req.headers.get("authorization") === `Bearer ${secret}`
}

// Cron endpoints that accept CRON_SECRET instead of an admin cookie. The
// route re-checks the secret itself.
const CRON_PATHS = new Set(["/api/agents/run"])

// [max requests, window in ms] per IP. In-memory, so it is per server
// instance — a speed bump against scripted abuse, not a hard guarantee.
const LIMITS: { path: RegExp; max: number; windowMs: number }[] = [
  { path: /^\/api\/admin\/session$/, max: 8, windowMs: 15 * 60_000 },
  { path: /^\/api\/chat$/, max: 20, windowMs: 60_000 },
  {
    path: /^\/api\/(contact|newsletter|leads|quote\/[\w-]+|rental-application(\/(start|identity|sign))?|rental-payment\/(negotiate-price|create-intent|create-setup|change-rent|start-subscription|accept-terms|licence)|agreements\/[\w-]+\/(sign|card))$/,
    max: 6,
    windowMs: 60_000,
  },
  { path: /^\/api\/booking-link\/opened$/, max: 20, windowMs: 60_000 },
  // Admin-only, but it can send email.
  { path: /^\/api\/rental-admin\/booking-links$/, max: 30, windowMs: 60_000 },
]

const hits = new Map<string, number[]>()

function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now()
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs)
  recent.push(now)
  hits.set(key, recent)
  if (hits.size > 5000) hits.clear()
  return recent.length > max
}

function clientIp(req: NextRequest): string {
  return req.ip ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
}

function needsAdmin(req: NextRequest): AdminRole[] | null {
  const { pathname, searchParams } = req.nextUrl
  // Customers poll their own offer by id; only the full list is admin-only.
  if (
    pathname === "/api/rental-payment/negotiate-price" &&
    req.method === "GET" &&
    !searchParams.get("id")
  ) {
    return BOTH
  }
  if (CRON_PATHS.has(pathname) && isCronRequest(req)) return null
  const rule =PROTECTED.find((r) => r.path.test(pathname) && r.methods.includes(req.method))
  return rule ? rule.roles : null
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  const roles = needsAdmin(req)
  if (roles) {
    const have = await rolesFromRequest(req)
    if (!have.some((r) => roles.includes(r))) {
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
    }
  }

  // Booking links: one shared counter per visitor, so trying lots of different
  // tokens counts towards the same limit.
  if (pathname.startsWith("/rent/") && rateLimited(`rent|${clientIp(req)}`, 60, 60_000)) {
    return new NextResponse(`Too many requests. Please wait a minute, or call us on ${SITE_PHONE_LOCAL}.`, {
      status: 429,
    })
  }

  if (req.method === "POST") {
    const limit = LIMITS.find((l) => l.path.test(pathname))
    if (limit && rateLimited(`${pathname}|${clientIp(req)}`, limit.max, limit.windowMs)) {
      return NextResponse.json(
        { error: "Too many requests — please wait a minute and try again." },
        { status: 429 },
      )
    }
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/api/:path*", "/rent/:path*"],
}
