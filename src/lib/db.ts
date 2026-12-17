import { cache } from "react"
import { revalidateTag, unstable_cache } from "next/cache"
import { neon, type NeonQueryFunction } from "@neondatabase/serverless"
import { securitySolutions } from "@/data/security-solutions"
import { seedVehicles as VEHICLE_SEED } from "@/data/car-rental"
import type { Product, ProductInput } from "@/lib/products"
import {
  normaliseRego,
  parseVehicleStatus,
  type RentalVehicle,
  type VehicleInput,
} from "@/lib/vehicles"
import { photoPath } from "@/lib/vehicle-photos"
import {
  DEFAULT_INSURANCE_EXCESS,
  OPEN_CLAIM_STATUSES,
  type AtFault,
  type ClaimStatus,
} from "@/lib/insurance-excess"

// Database layer. Server-only (imports @neondatabase/serverless) — only import
// from route handlers, never from client components. Connects via DATABASE_URL
// (injected by Vercel's native Neon integration; we also accept POSTGRES_URL).
// The client is created lazily so a missing connection string surfaces as a
// clear error at query time rather than crashing on import; callers wrap reads
// so the public page falls back to an empty grid instead of 500ing.
//
// This holds two catalogs — security `products` and car rental `vehicles` —
// plus a generic `site_settings` key/JSONB table used for dashboard-editable
// settings (see catalog-store.ts). Leads stay on Vercel KV.

let client: NeonQueryFunction<false, false> | null = null

function sql(): NeonQueryFunction<false, false> {
  if (client) return client
  const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL
  if (!url) {
    throw new Error(
      "No database connection string — set DATABASE_URL (or POSTGRES_URL).",
    )
  }
  // The Neon serverless driver runs every query as an HTTP `fetch` to the
  // Neon SQL endpoint. In the Next.js App Router that fetch is wrapped by the
  // Data Cache, so without this the very first SELECT result gets cached and
  // re-served forever — newly inserted/updated products persist in Postgres but
  // never appear on refresh. `cache: "no-store"` opts those queries out so
  // reads always hit the live database.
  client = neon(url, { fetchOptions: { cache: "no-store" } })
  return client
}

// Categories for the seeded surveillance products (the static data file has no
// category field). Products without an entry seed with no category; the admin
// can add one later in the dashboard.
const SEED_CATEGORY: Record<string, string> = {
  "hd-bullet-cam": "Cameras",
  "dome-cam": "Cameras",
  "ptz-cam": "Cameras",
  "solar-cam": "Cameras",
  "nvr-system": "Recorders",
  "doorbell-cam": "Doorbells",
}

interface ProductRow {
  id: string
  name: string
  description: string | null
  sku: string | null
  image_url: string | null
  category: string | null
  price: string | number
  discount_price: string | number | null
  badge: string | null
  in_stock: boolean
  solution_slug: string
  created_at: string | Date
}

function toProduct(r: ProductRow): Product {
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    sku: r.sku ?? "",
    imageUrl: r.image_url ?? "",
    category: r.category ?? "",
    // NUMERIC comes back as a string from the driver.
    price: Number(r.price),
    discountPrice: r.discount_price == null ? null : Number(r.discount_price),
    badge: r.badge ?? null,
    inStock: r.in_stock,
    solutionSlug: r.solution_slug,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
  }
}

/** True when a connection string is configured, so callers can pick a fallback. */
export function hasDatabase(): boolean {
  return Boolean(process.env.DATABASE_URL ?? process.env.POSTGRES_URL)
}

/**
 * Generic settings table. One row per setting key, value as JSONB — dashboard
 * settings need no schema migration when a new editable field appears.
 * Created by ensureSchema(); createSettingsTable() lets a caller create just
 * this table lazily without touching the products schema.
 */
export async function createSettingsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS site_settings (
      key        TEXT PRIMARY KEY,
      value      JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
}

/** Read one setting, or null when the key has never been written. */
export async function readSetting<T = unknown>(key: string): Promise<T | null> {
  const rows = (await sql()`
    SELECT value FROM site_settings WHERE key = ${key}
  `) as { value: T }[]
  return rows[0]?.value ?? null
}

/** Upsert one setting. Overwrites the whole value. */
export async function writeSetting(key: string, value: unknown): Promise<void> {
  // The driver serialises objects to a JSON string; cast it back to jsonb.
  const json = JSON.stringify(value)
  await sql()`
    INSERT INTO site_settings (key, value, updated_at)
    VALUES (${key}, ${json}::jsonb, now())
    ON CONFLICT (key) DO UPDATE
      SET value = ${json}::jsonb, updated_at = now()
  `
}

/** Create the vehicles table if absent. Idempotent. */
export async function createVehiclesTable(): Promise<void> {
  const db = sql()
  await db`
    CREATE TABLE IF NOT EXISTS vehicles (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      year        INTEGER NOT NULL DEFAULT 0,
      make        TEXT,
      model       TEXT,
      type        TEXT,
      rego        TEXT,
      image       TEXT,
      images      JSONB NOT NULL DEFAULT '[]'::jsonb,
      image_alt   TEXT,
      weekly_rate NUMERIC NOT NULL DEFAULT 0,
      bond        NUMERIC NOT NULL DEFAULT 0,
      available   BOOLEAN NOT NULL DEFAULT true,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      variant      TEXT,
      fuel_type    TEXT,
      engine       TEXT,
      transmission TEXT,
      seats        INTEGER NOT NULL DEFAULT 5,
      colours      JSONB NOT NULL DEFAULT '[]'::jsonb,
      status       TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`
    CREATE INDEX IF NOT EXISTS vehicles_sort_order_idx ON vehicles (sort_order)
  `
  // Migrations for fleets created before the specification columns existed.
  // The live table predates them, so these run on the next /api/db/setup.
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS variant TEXT`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS fuel_type TEXT`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS engine TEXT`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS transmission TEXT`
  await db`
    ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS seats INTEGER NOT NULL DEFAULT 5
  `
  await db`
    ALTER TABLE vehicles
    ADD COLUMN IF NOT EXISTS colours JSONB NOT NULL DEFAULT '[]'::jsonb
  `
  // status ('available' | 'coming_soon' | 'hidden') replaced the old
  // show-on-site boolean. `available` is still written, as "bookable", so
  // anything reading the old column never offers a car that isn't.
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS status TEXT`
  await db`
    UPDATE vehicles
    SET status = CASE WHEN available THEN 'available' ELSE 'hidden' END
    WHERE status IS NULL
  `
  // One plate, one car. Case-insensitive, and blank regos (a car added before
  // its plate is known) are left out so several can coexist.
  await migrateVehicleCompliance()
  await db`
    CREATE UNIQUE INDEX IF NOT EXISTS vehicles_rego_unique
    ON vehicles (upper(rego))
    WHERE rego IS NOT NULL AND rego <> ''
  `
}

/**
 * Compliance dates (internal, shown only in the dashboards) and when the
 * status last changed — the weekly Fleet agent reads both. Cars that predate
 * status_changed_at start from their created_at. Idempotent.
 */
async function migrateVehicleCompliance(): Promise<void> {
  const db = sql()
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS rego_expiry DATE`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS ctp_expiry DATE`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS insurance_expiry DATE`
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS next_service_date DATE`
  // Added without a default first: a default would stamp every existing row
  // with the migration time instead of letting the backfill use created_at.
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ`
  await db`
    UPDATE vehicles SET status_changed_at = created_at WHERE status_changed_at IS NULL
  `
  await db`ALTER TABLE vehicles ALTER COLUMN status_changed_at SET DEFAULT now()`
  // Per-car Insurance Access Fee (excess), charged after an approved claim.
  await db`
    ALTER TABLE vehicles
    ADD COLUMN IF NOT EXISTS insurance_excess NUMERIC NOT NULL DEFAULT 1250
  `
  // Recommended bond for the card / BECS checkout. Nullable: blank = use bond.
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS bond_amount NUMERIC`
  // Lowest weekly rent a renter can enter at checkout. Blank = 80% of weekly_rate.
  await db`ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS min_weekly_rent NUMERIC`
}

let vehicleCompliance: Promise<void> | null = null

/**
 * Runs migrateVehicleCompliance once per server instance, so a vehicle save
 * right after a deploy works before anyone has visited /api/db/setup.
 */
export function ensureVehicleCompliance(): Promise<void> {
  vehicleCompliance ??= migrateVehicleCompliance().catch((e) => {
    vehicleCompliance = null // let the next request retry
    throw e
  })
  return vehicleCompliance
}

/** Turns the unique-index violation into a message the dashboard can show. */
function regoTaken(err: unknown, rego: string): Error | null {
  const e = err as { code?: string; message?: string }
  const hit = e?.code === "23505" || /vehicles_rego_unique/.test(e?.message ?? "")
  return hit ? new Error(`Rego ${rego} is already on another vehicle.`) : null
}

/** Create the active_rentals table if absent. Idempotent. */
export async function createActiveRentalsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS active_rentals (
      id                 TEXT PRIMARY KEY,
      vehicle_id         TEXT NOT NULL,
      vehicle_name       TEXT NOT NULL,
      vehicle_rego       TEXT NOT NULL,
      customer_name      TEXT NOT NULL,
      customer_email     TEXT NOT NULL,
      customer_phone     TEXT NOT NULL,
      weekly_rent        NUMERIC NOT NULL,
      last_payment_date  TIMESTAMPTZ NOT NULL,
      next_due_date      TIMESTAMPTZ NOT NULL,
      status             TEXT NOT NULL DEFAULT 'active',
      reminder_sent_at   TIMESTAMPTZ,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
}

/** Create the price_negotiations table if absent. Idempotent. */
export async function createNegotiationsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS price_negotiations (
      id             TEXT PRIMARY KEY,
      vehicle_id     TEXT NOT NULL,
      vehicle_name   TEXT NOT NULL,
      customer_name  TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      listed_price   NUMERIC NOT NULL,
      offered_price  NUMERIC NOT NULL,
      status         TEXT NOT NULL DEFAULT 'pending',
      approved_price NUMERIC,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      responded_at   TIMESTAMPTZ
    )
  `
}

/** Create the rental_agreements table if absent. Idempotent. */
export async function createRentalAgreementsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS rental_agreements (
      id                        TEXT PRIMARY KEY,
      vehicle_id                TEXT NOT NULL,
      vehicle_name               TEXT NOT NULL,
      vehicle_rego               TEXT NOT NULL,
      customer_name              TEXT NOT NULL,
      customer_email             TEXT NOT NULL,
      customer_phone             TEXT NOT NULL,
      listed_weekly_rate         NUMERIC NOT NULL,
      agreed_weekly_rate         NUMERIC NOT NULL,
      bond_weeks                 INTEGER NOT NULL DEFAULT 0,
      bond_amount                NUMERIC NOT NULL DEFAULT 0,
      payment_method              TEXT,
      stripe_customer_id          TEXT,
      stripe_subscription_id      TEXT,
      stripe_payment_method_id    TEXT,
      status                      TEXT NOT NULL DEFAULT 'active',
      start_date                  TIMESTAMPTZ NOT NULL DEFAULT now(),
      return_date                 TIMESTAMPTZ,
      created_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
}

/** Create the lease_agreements table if absent. Idempotent. */
export async function createLeaseAgreementsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS lease_agreements (
      id                    TEXT PRIMARY KEY,
      renter_name           TEXT NOT NULL,
      renter_address        TEXT,
      renter_dob            TEXT,
      licence_number        TEXT,
      licence_state         TEXT,
      renter_phone          TEXT,
      renter_email          TEXT NOT NULL,
      vehicle_id            TEXT,
      rego                  TEXT NOT NULL,
      make                  TEXT,
      model                 TEXT,
      year                  TEXT,
      vin                   TEXT,
      odometer_start        TEXT,
      weekly_rent           NUMERIC NOT NULL,
      security_deposit      NUMERIC DEFAULT 0,
      insurance_access_fee  NUMERIC DEFAULT 0,
      start_date            TEXT,
      start_time            TEXT,
      status                TEXT DEFAULT 'pending_signature',
      signature_data        TEXT,
      signed_at             TIMESTAMPTZ,
      signed_ip             TEXT,
      created_at            TIMESTAMPTZ DEFAULT NOW()
    )
  `
}

/** Create the security_packages table if absent. Idempotent. */
export async function createPackagesTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS security_packages (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL,
      brand                 TEXT NOT NULL,
      solution_slug         TEXT NOT NULL,
      description           TEXT,
      image                 TEXT,
      badge                 TEXT,
      items                 JSONB NOT NULL,
      calculated_subtotal   NUMERIC NOT NULL,
      package_price         NUMERIC NOT NULL,
      discount_percent      INTEGER NOT NULL DEFAULT 0,
      install_fee_per_unit  NUMERIC NOT NULL DEFAULT 150,
      total_units           INTEGER NOT NULL,
      in_stock              BOOLEAN NOT NULL DEFAULT true,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await sql()`
    CREATE INDEX IF NOT EXISTS security_packages_solution_slug_idx
    ON security_packages (solution_slug)
  `
}

/** Create the products + vehicles + settings tables if absent. Idempotent. */
export async function ensureSchema(): Promise<void> {
  const db = sql()
  await createSettingsTable()
  await createVehiclesTable()
  await createActiveRentalsTable()
  await createPackagesTable()
  await createNegotiationsTable()
  await createRentalAgreementsTable()
  await ensureLeaseSchema()
  await ensureRentalProtectionSchema()
  await ensureAccidentClaimsSchema()
  await createAgentReportsTable()
  await db`
    CREATE TABLE IF NOT EXISTS products (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      description    TEXT,
      sku            TEXT,
      image_url      TEXT,
      category       TEXT,
      price          NUMERIC NOT NULL DEFAULT 0,
      discount_price NUMERIC,
      badge          TEXT,
      in_stock       BOOLEAN NOT NULL DEFAULT true,
      solution_slug  TEXT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`
    CREATE INDEX IF NOT EXISTS products_solution_slug_idx
    ON products (solution_slug)
  `
  // Migration for tables created before the description column existed.
  await db`ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT`
}

/**
 * Marks recording that a seed has already been run, so /api/db/setup can be
 * visited again (to create a new table, say) without resurrecting rows the
 * admin deleted. ON CONFLICT DO NOTHING protects against duplicates but not
 * against deletions: a deleted seed row has no id to conflict with, so a second
 * seed run brings it straight back. These marks are the fix.
 */
async function seedAlreadyRun(key: string): Promise<boolean> {
  await createSettingsTable()
  return (await readSetting<{ at: string }>(`seed:${key}`)) !== null
}

async function markSeedRun(key: string): Promise<void> {
  await writeSetting(`seed:${key}`, { at: new Date().toISOString() })
}

/**
 * Seed every security solution's products from the static data file. Runs at
 * most once — see seedAlreadyRun. Within a run, existing rows (matched by id)
 * are left untouched so admin edits survive. Returns the number of rows
 * inserted, or -1 when the seed was skipped because it had already run.
 */
export async function seedAllProducts(force = false): Promise<number> {
  if (!force && (await seedAlreadyRun("products"))) return -1
  const db = sql()

  let inserted = 0
  for (const solution of securitySolutions) {
    // SKU prefix derived from the solution id (e.g. surveillance → "SUR"),
    // matching the original surveillance seed convention.
    const prefix = solution.id.slice(0, 3).toUpperCase()
    for (const p of solution.products) {
      // RETURNING id yields a row only when the INSERT actually happened (no
      // conflict), which lets us count inserts without full query metadata.
      const rows = (await db`
        INSERT INTO products
          (id, name, description, sku, image_url, category, price, discount_price, badge, in_stock, solution_slug)
        VALUES (
          ${p.id},
          ${p.name},
          ${p.description},
          ${`${prefix}-${p.id.toUpperCase()}`},
          ${p.image},
          ${SEED_CATEGORY[p.id] ?? null},
          ${p.price},
          ${null},
          ${p.badge ?? null},
          ${p.inStock},
          ${solution.slug}
        )
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      `) as { id: string }[]
      inserted += rows.length
    }
  }
  await markSeedRun("products")
  return inserted
}

/** All products, optionally filtered to one solution slug. */
export async function getProducts(solutionSlug?: string): Promise<Product[]> {
  const db = sql()
  const rows = (solutionSlug
    ? await db`
        SELECT * FROM products
        WHERE solution_slug = ${solutionSlug}
        ORDER BY created_at ASC
      `
    : await db`SELECT * FROM products ORDER BY created_at ASC`) as ProductRow[]
  return rows.map(toProduct)
}

/** One product by id, or null. Used to price packages from live DB data. */
export async function getProduct(id: string): Promise<Product | null> {
  const rows = (await sql()`
    SELECT * FROM products WHERE id = ${id}
  `) as ProductRow[]
  return rows[0] ? toProduct(rows[0]) : null
}

function newId(): string {
  return `prod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export async function createProduct(input: ProductInput): Promise<Product> {
  const db = sql()
  const id = newId()
  const rows = (await db`
    INSERT INTO products
      (id, name, description, sku, image_url, category, price, discount_price, badge, in_stock, solution_slug)
    VALUES (
      ${id},
      ${input.name},
      ${input.description || null},
      ${input.sku || null},
      ${input.imageUrl || null},
      ${input.category || null},
      ${input.price},
      ${input.discountPrice},
      ${input.badge || null},
      ${input.inStock},
      ${input.solutionSlug}
    )
    RETURNING *
  `) as ProductRow[]
  return toProduct(rows[0])
}

export async function updateProduct(
  id: string,
  input: ProductInput,
): Promise<Product | null> {
  const db = sql()
  const rows = (await db`
    UPDATE products SET
      name           = ${input.name},
      description    = ${input.description || null},
      sku            = ${input.sku || null},
      image_url      = ${input.imageUrl || null},
      category       = ${input.category || null},
      price          = ${input.price},
      discount_price = ${input.discountPrice},
      badge          = ${input.badge || null},
      in_stock       = ${input.inStock},
      solution_slug  = ${input.solutionSlug}
    WHERE id = ${id}
    RETURNING *
  `) as ProductRow[]
  return rows[0] ? toProduct(rows[0]) : null
}

export async function deleteProduct(id: string): Promise<boolean> {
  const db = sql()
  const rows = (await db`DELETE FROM products WHERE id = ${id} RETURNING id`) as {
    id: string
  }[]
  return rows.length > 0
}

/* ───────────────────── Car rental fleet ───────────────────── */

interface VehicleRow {
  id: string
  name: string
  year: number
  make: string | null
  model: string | null
  type: string | null
  rego: string | null
  image: string | null
  // JSONB — the driver hands this back already parsed.
  images: unknown
  image_alt: string | null
  weekly_rate: string | number
  bond: string | number
  // Absent until the bond_amount migration has run.
  bond_amount?: string | number | null
  min_weekly_rent?: string | number | null
  // Absent until the insurance_excess migration has run.
  insurance_excess?: string | number | null
  available: boolean
  status: string | null
  sort_order: number
  variant: string | null
  fuel_type: string | null
  engine: string | null
  transmission: string | null
  seats: number | null
  // JSONB — parsed by the driver, like `images`.
  colours: unknown
  // DATE columns. Absent from the light query and until the migration runs.
  rego_expiry?: string | Date | null
  ctp_expiry?: string | Date | null
  insurance_expiry?: string | Date | null
  next_service_date?: string | Date | null
  created_at: string | Date
}

/**
 * A DATE column as "YYYY-MM-DD". The driver may hand back a string or a Date
 * built at local midnight, so a Date is read with local getters — reading it
 * as UTC would shift the day in Brisbane.
 */
function dateOnly(v: string | Date | null | undefined): string {
  if (!v) return ""
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return ""
    const p = (n: number) => String(n).padStart(2, "0")
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`
  }
  return String(v).slice(0, 10)
}

function toVehicle(r: VehicleRow): RentalVehicle {
  return {
    id: r.id,
    name: r.name,
    year: Number(r.year),
    make: r.make ?? "",
    model: r.model ?? "",
    type: r.type ?? "",
    rego: r.rego ?? "",
    image: r.image ?? "",
    images: Array.isArray(r.images) ? r.images.map(String) : [],
    imageAlt: r.image_alt ?? "",
    // NUMERIC comes back as a string from the driver.
    weeklyRate: Number(r.weekly_rate),
    bond: Number(r.bond),
    bondAmount: r.bond_amount == null ? null : Number(r.bond_amount),
    minWeeklyRent: r.min_weekly_rent == null ? null : Number(r.min_weekly_rent),
    insuranceExcess:
      r.insurance_excess == null ? DEFAULT_INSURANCE_EXCESS : Number(r.insurance_excess),
    // Rows not yet migrated fall back to the old boolean.
    status: r.status
      ? parseVehicleStatus(r.status)
      : r.available ? "available" : "hidden",
    sortOrder: Number(r.sort_order),
    variant: r.variant ?? "",
    fuelType: r.fuel_type ?? "",
    engine: r.engine ?? "",
    transmission: r.transmission ?? "",
    // A car added before the column existed reads back null — 5 seats is the
    // right answer for every car on this yard, and beats rendering "0 Seats".
    seats: r.seats == null ? 5 : Number(r.seats),
    colours: Array.isArray(r.colours) ? r.colours.map(String) : [],
    regoExpiry: dateOnly(r.rego_expiry),
    ctpExpiry: dateOnly(r.ctp_expiry),
    insuranceExpiry: dateOnly(r.insurance_expiry),
    nextServiceDate: dateOnly(r.next_service_date),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
  }
}

/**
 * The whole fleet, in display order. `sort_order` is admin-controlled so cars
 * can be re-ordered without touching created_at, which breaks the ties.
 */
export async function getVehicles(): Promise<RentalVehicle[]> {
  const rows = (await sql()`
    SELECT * FROM vehicles ORDER BY sort_order ASC, created_at ASC
  `) as VehicleRow[]
  return rows.map(toVehicle)
}

/**
 * Hero numbers for the car rental pages. onYard: every listed car, coming soon
 * included. available: bookable cars not currently out on rent.
 */
export async function getFleetCounts(): Promise<{ onYard: number; available: number }> {
  const [vehicles, rented] = await Promise.all([getVehiclesLight(), getRentedVehicleIds()])
  return {
    onYard: vehicles.filter((v) => v.status !== "hidden").length,
    available: vehicles.filter((v) => v.status === "available" && !rented.has(v.id)).length,
  }
}

/**
 * The fleet without the photo data — for public pages and counts.
 *
 * Dashboard photos are stored inline as data URLs, so `SELECT *` over the
 * fleet moves megabytes from Neon on every request (seconds of TTFB). This
 * leaves the gallery out and swaps an inline main photo for its
 * /api/vehicles/photo URL, versioned by an md5 Postgres computes in place.
 * Everything else matches getVehicles(), rego included. Callers still pass
 * the result through toPublicVehicle, which drops the price of a car that is
 * not bookable yet.
 *
 * Cached, because this query sits in front of the first byte of every car
 * rental page and a cold Neon connection costs a second or more of mobile
 * LCP. Every write below calls vehiclesChanged(), so a dashboard edit shows on
 * the next page load; the 60 s revalidate only covers edits made outside the
 * app (SQL console, another deployment). Rented/available is not part of this
 * query and stays live. React cache on top makes it one read per render: the
 * hub needs it for the counts, the price range and the grid.
 */
export const getVehiclesLight = cache(
  (): Promise<RentalVehicle[]> => cachedVehiclesLight(),
)

const VEHICLES_TAG = "vehicles"

/** Drop the cached fleet after a write. A no-op outside a request. */
function vehiclesChanged(): void {
  try {
    revalidateTag(VEHICLES_TAG)
  } catch {
    /* no request scope (script, build): nothing cached to drop */
  }
}

const cachedVehiclesLight = unstable_cache(readVehiclesLight, ["vehicles-light"], {
  tags: [VEHICLES_TAG],
  revalidate: 60,
})

async function readVehiclesLight(): Promise<RentalVehicle[]> {
  const rows = (await sql()`
    SELECT id, name, year, make, model, type, rego,
           CASE WHEN image LIKE 'data:%' THEN NULL ELSE image END AS image,
           CASE WHEN image LIKE 'data:%' THEN md5(image) END AS image_md5,
           '[]'::jsonb AS images,
           image_alt, weekly_rate, bond, insurance_excess, available, status, sort_order,
           variant, fuel_type, engine, transmission, seats, colours, created_at,
           (to_jsonb(vehicles) ->> 'bond_amount')::numeric AS bond_amount
    FROM vehicles ORDER BY sort_order ASC, created_at ASC
  `) as (VehicleRow & { image_md5: string | null })[]
  return rows.map((r) => {
    const v = toVehicle(r)
    return r.image_md5 ? { ...v, image: photoPath(v.id, 0, r.image_md5) } : v
  })
}

/** One vehicle by id, or null. */
export async function getVehicle(id: string): Promise<RentalVehicle | null> {
  const rows = (await sql()`
    SELECT * FROM vehicles WHERE id = ${id}
  `) as VehicleRow[]
  return rows[0] ? toVehicle(rows[0]) : null
}

/**
 * One stored photo of a vehicle (n = 0 is the main photo, 1… the gallery in
 * order) plus its status. Picked out in SQL: a full row carries every gallery
 * photo as an inline data URL — megabytes — and the photo route needs one.
 * Null when the vehicle does not exist; `src` is "" when that slot is empty.
 */
export async function getVehiclePhoto(
  id: string,
  n: number,
): Promise<{ src: string; status: RentalVehicle["status"] } | null> {
  const rows = (await sql()`
    SELECT status, available,
           CASE WHEN ${n}::int = 0 THEN image ELSE images ->> (${n}::int - 1) END AS src
    FROM vehicles WHERE id = ${id}
  `) as { status: string | null; available: boolean; src: string | null }[]
  const r = rows[0]
  if (!r) return null
  return {
    src: r.src ?? "",
    status: r.status ? parseVehicleStatus(r.status) : r.available ? "available" : "hidden",
  }
}

/** A blank / zero / junk excess saves as the default rather than $0. */
function excessOrDefault(x: number): number {
  return Number.isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : DEFAULT_INSURANCE_EXCESS
}

function newVehicleId(): string {
  return `veh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export async function createVehicle(input: VehicleInput): Promise<RentalVehicle> {
  await ensureVehicleCompliance()
  const db = sql()
  const id = newVehicleId()
  // The driver serialises arrays to a Postgres array literal, which JSONB will
  // not accept — send JSON text and cast it, the same way writeSetting does.
  const images = JSON.stringify(input.images)
  const colours = JSON.stringify(input.colours)
  const rego = normaliseRego(input.rego)
  const rows = (await db`
    INSERT INTO vehicles
      (id, name, year, make, model, type, rego, image, images, image_alt,
       weekly_rate, bond, insurance_excess, available, status, sort_order,
       variant, fuel_type, engine, transmission, seats, colours,
       rego_expiry, ctp_expiry, insurance_expiry, next_service_date, bond_amount,
       min_weekly_rent)
    VALUES (
      ${id},
      ${input.name},
      ${input.year},
      ${input.make || null},
      ${input.model || null},
      ${input.type || null},
      ${rego || null},
      ${input.image || null},
      ${images}::jsonb,
      ${input.imageAlt || null},
      ${input.weeklyRate},
      ${input.bond},
      ${excessOrDefault(input.insuranceExcess)},
      ${input.status === "available"},
      ${input.status},
      ${input.sortOrder},
      ${input.variant || null},
      ${input.fuelType || null},
      ${input.engine || null},
      ${input.transmission || null},
      ${input.seats},
      ${colours}::jsonb,
      ${input.regoExpiry || null}::date,
      ${input.ctpExpiry || null}::date,
      ${input.insuranceExpiry || null}::date,
      ${input.nextServiceDate || null}::date,
      ${input.bondAmount ?? null},
      ${input.minWeeklyRent ?? null}
    )
    RETURNING *
  `.catch((err) => {
    throw regoTaken(err, rego) ?? err
  })) as VehicleRow[]
  vehiclesChanged()
  return toVehicle(rows[0])
}

export async function updateVehicle(
  id: string,
  input: VehicleInput,
): Promise<RentalVehicle | null> {
  await ensureVehicleCompliance()
  const db = sql()
  const images = JSON.stringify(input.images)
  const colours = JSON.stringify(input.colours)
  const rego = normaliseRego(input.rego)
  const rows = (await db`
    UPDATE vehicles SET
      name        = ${input.name},
      year        = ${input.year},
      make        = ${input.make || null},
      model       = ${input.model || null},
      type        = ${input.type || null},
      rego        = ${rego || null},
      image       = ${input.image || null},
      images      = ${images}::jsonb,
      image_alt   = ${input.imageAlt || null},
      weekly_rate = ${input.weeklyRate},
      bond        = ${input.bond},
      bond_amount = ${input.bondAmount ?? null},
      min_weekly_rent = ${input.minWeeklyRent ?? null},
      insurance_excess = ${excessOrDefault(input.insuranceExcess)},
      available   = ${input.status === "available"},
      -- Right-hand side reads the old row, so this compares old vs new status.
      status_changed_at = CASE WHEN status IS DISTINCT FROM ${input.status}
                               THEN now() ELSE status_changed_at END,
      status      = ${input.status},
      sort_order  = ${input.sortOrder},
      variant      = ${input.variant || null},
      fuel_type    = ${input.fuelType || null},
      engine       = ${input.engine || null},
      transmission = ${input.transmission || null},
      seats        = ${input.seats},
      colours      = ${colours}::jsonb,
      rego_expiry       = ${input.regoExpiry || null}::date,
      ctp_expiry        = ${input.ctpExpiry || null}::date,
      insurance_expiry  = ${input.insuranceExpiry || null}::date,
      next_service_date = ${input.nextServiceDate || null}::date
    WHERE id = ${id}
    RETURNING *
  `.catch((err) => {
    throw regoTaken(err, rego) ?? err
  })) as VehicleRow[]
  vehiclesChanged()
  return rows[0] ? toVehicle(rows[0]) : null
}

export async function deleteVehicle(id: string): Promise<boolean> {
  const rows = (await sql()`
    DELETE FROM vehicles WHERE id = ${id} RETURNING id
  `) as { id: string }[]
  vehiclesChanged()
  return rows.length > 0
}

/**
 * Seed the fleet from the static list in src/data/car-rental.ts. Runs at most
 * once (see seedAlreadyRun) so a later /api/db/setup never brings back a car
 * the admin sold and deleted. Within a run, existing rows are left untouched,
 * so the weekly rates and photos set in the dashboard survive. Returns rows
 * inserted, or -1 when the seed was skipped because it had already run.
 */
export async function seedAllVehicles(force = false): Promise<number> {
  if (!force && (await seedAlreadyRun("vehicles"))) return -1
  const db = sql()
  let inserted = 0
  for (const v of VEHICLE_SEED) {
    const images = JSON.stringify(v.images)
    const colours = JSON.stringify(v.colours)
    const rows = (await db`
      INSERT INTO vehicles
        (id, name, year, make, model, type, rego, image, images, image_alt,
         weekly_rate, bond, available, status, sort_order,
         variant, fuel_type, engine, transmission, seats, colours)
      VALUES (
        ${v.id}, ${v.name}, ${v.year}, ${v.make}, ${v.model}, ${v.type},
        ${v.rego}, ${v.image}, ${images}::jsonb, ${v.imageAlt},
        ${v.weeklyRate}, ${v.bond}, ${v.status === "available"}, ${v.status},
        ${v.sortOrder},
        ${v.variant}, ${v.fuelType}, ${v.engine}, ${v.transmission},
        ${v.seats}, ${colours}::jsonb
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `) as { id: string }[]
    inserted += rows.length
  }
  await markSeedRun("vehicles")
  vehiclesChanged()
  return inserted
}

/**
 * Fill in the specifications (variant, fuel, engine, transmission, seats,
 * colours) for the original 16 cars.
 *
 * The fleet seed has already run on the live database, so those rows exist with
 * the spec columns empty and seedAllVehicles will never touch them again. This
 * fills the blanks in — and only the blanks: a row whose variant the admin has
 * already set is left alone, and the whole pass is marked done so it cannot
 * come back and undo a spec they deliberately cleared. Returns rows filled, or
 * -1 when it had already run.
 */
export async function backfillVehicleSpecs(force = false): Promise<number> {
  if (!force && (await seedAlreadyRun("vehicle-specs"))) return -1
  const db = sql()
  let filled = 0
  for (const v of VEHICLE_SEED) {
    const colours = JSON.stringify(v.colours)
    const rows = (await db`
      UPDATE vehicles SET
        variant      = ${v.variant},
        fuel_type    = ${v.fuelType},
        engine       = ${v.engine},
        transmission = ${v.transmission},
        seats        = ${v.seats},
        colours      = ${colours}::jsonb
      WHERE id = ${v.id}
        AND (variant IS NULL OR variant = '')
      RETURNING id
    `) as { id: string }[]
    filled += rows.length
  }
  await markSeedRun("vehicle-specs")
  vehiclesChanged()
  return filled
}

/* ───────────────────── Active rentals (weekly rent reminders) ───────────────────── */

export interface ActiveRentalInput {
  id: string
  vehicleId: string
  vehicleName: string
  vehicleRego: string
  customerName: string
  customerEmail: string
  customerPhone: string
  weeklyRent: number
}

export interface ActiveRental {
  id: string
  vehicleId: string
  vehicleName: string
  vehicleRego: string
  customerName: string
  customerEmail: string
  customerPhone: string
  weeklyRent: number
  nextDueDate: string
  reminderSentAt: string | null
}

interface ActiveRentalRow {
  id: string
  vehicle_id: string
  vehicle_name: string
  vehicle_rego: string
  customer_name: string
  customer_email: string
  customer_phone: string
  weekly_rent: string | number
  next_due_date: string | Date
  reminder_sent_at: string | Date | null
}

function toActiveRental(r: ActiveRentalRow): ActiveRental {
  return {
    id: r.id,
    vehicleId: r.vehicle_id,
    vehicleName: r.vehicle_name,
    vehicleRego: r.vehicle_rego,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    customerPhone: r.customer_phone,
    weeklyRent: Number(r.weekly_rent),
    nextDueDate: new Date(r.next_due_date).toISOString(),
    reminderSentAt: r.reminder_sent_at ? new Date(r.reminder_sent_at).toISOString() : null,
  }
}

/**
 * Records a successful rent payment so the reminder cron knows when the next
 * week's rent falls due. `id` is the Stripe PaymentIntent id — ON CONFLICT DO
 * NOTHING makes the webhook's at-least-once delivery safe to insert twice.
 */
export async function insertActiveRental(input: ActiveRentalInput): Promise<void> {
  await createActiveRentalsTable()
  await sql()`
    INSERT INTO active_rentals (
      id, vehicle_id, vehicle_name, vehicle_rego,
      customer_name, customer_email, customer_phone,
      weekly_rent, last_payment_date, next_due_date, status
    ) VALUES (
      ${input.id}, ${input.vehicleId}, ${input.vehicleName}, ${input.vehicleRego},
      ${input.customerName}, ${input.customerEmail}, ${input.customerPhone},
      ${input.weeklyRent}, now(), now() + INTERVAL '7 days', 'active'
    )
    ON CONFLICT (id) DO NOTHING
  `
}

/**
 * Active rentals whose rent falls due within the next 24 hours and have not
 * had a reminder sent in the last 6 days — so the same rental is not
 * re-emailed every time the daily cron runs.
 */
export async function getRentalsDueForReminder(): Promise<ActiveRental[]> {
  const rows = (await sql()`
    SELECT * FROM active_rentals
    WHERE status = 'active'
      AND next_due_date <= now() + INTERVAL '1 day'
      AND (reminder_sent_at IS NULL OR reminder_sent_at < now() - INTERVAL '6 days')
  `) as ActiveRentalRow[]
  return rows.map(toActiveRental)
}

/** Marks a reminder as sent so it is not re-sent on the next cron run. */
export async function markReminderSent(id: string): Promise<void> {
  await sql()`
    UPDATE active_rentals SET reminder_sent_at = now() WHERE id = ${id}
  `
}

/* ───────────────────── Security packages (bundle deals) ───────────────────── */

export interface PackageItem {
  productId: string
  productName: string
  quantity: number
  unitPrice: number
}

export interface SecurityPackageInput {
  id?: string
  name: string
  brand: string
  solutionSlug: string
  description: string
  image: string
  badge: string
  items: PackageItem[]
  calculatedSubtotal: number
  packagePrice: number
  discountPercent: number
  installFeePerUnit: number
  totalUnits: number
  inStock: boolean
}

export interface SecurityPackage extends SecurityPackageInput {
  id: string
  createdAt?: string
  updatedAt?: string
}

interface SecurityPackageRow {
  id: string
  name: string
  brand: string
  solution_slug: string
  description: string | null
  image: string | null
  badge: string | null
  items: unknown
  calculated_subtotal: string | number
  package_price: string | number
  discount_percent: number
  install_fee_per_unit: string | number
  total_units: number
  in_stock: boolean
  created_at: string | Date
  updated_at: string | Date
}

function toSecurityPackage(r: SecurityPackageRow): SecurityPackage {
  return {
    id: r.id,
    name: r.name,
    brand: r.brand,
    solutionSlug: r.solution_slug,
    description: r.description ?? "",
    image: r.image ?? "",
    badge: r.badge ?? "",
    items: (Array.isArray(r.items) ? r.items : []) as PackageItem[],
    calculatedSubtotal: Number(r.calculated_subtotal),
    packagePrice: Number(r.package_price),
    discountPercent: Number(r.discount_percent),
    installFeePerUnit: Number(r.install_fee_per_unit),
    totalUnits: Number(r.total_units),
    inStock: r.in_stock,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
  }
}

/** All packages, optionally filtered to one solution slug. In-stock only when
 *  filtering by slug (the public solution page never shows a sold-out bundle);
 *  the dashboard list (no slug) shows everything so the owner can re-enable one. */
export async function getPackages(slug?: string): Promise<SecurityPackage[]> {
  const db = sql()
  const rows = (slug
    ? await db`
        SELECT * FROM security_packages
        WHERE solution_slug = ${slug} AND in_stock = true
        ORDER BY created_at DESC
      `
    : await db`SELECT * FROM security_packages ORDER BY created_at DESC`) as SecurityPackageRow[]
  return rows.map(toSecurityPackage)
}

/** One package by id, or null. Used by the quote wizard's ?package=xxx flow. */
export async function getPackage(id: string): Promise<SecurityPackage | null> {
  const rows = (await sql()`
    SELECT * FROM security_packages WHERE id = ${id}
  `) as SecurityPackageRow[]
  return rows[0] ? toSecurityPackage(rows[0]) : null
}

function newPackageId(): string {
  return `pkg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** Create or update a package (upsert on id, matching createVehicle/updateVehicle's
 *  separate-id convention isn't used here since the dashboard form doesn't know the
 *  id ahead of time for a new package — ON CONFLICT keeps create and edit as one call). */
export async function upsertPackage(input: SecurityPackageInput): Promise<SecurityPackage> {
  const db = sql()
  const id = input.id || newPackageId()
  const items = JSON.stringify(input.items)
  const rows = (await db`
    INSERT INTO security_packages (
      id, name, brand, solution_slug, description, image, badge, items,
      calculated_subtotal, package_price, discount_percent,
      install_fee_per_unit, total_units, in_stock, updated_at
    ) VALUES (
      ${id}, ${input.name}, ${input.brand}, ${input.solutionSlug},
      ${input.description || null}, ${input.image || null}, ${input.badge || null},
      ${items}::jsonb,
      ${input.calculatedSubtotal}, ${input.packagePrice}, ${input.discountPercent},
      ${input.installFeePerUnit}, ${input.totalUnits}, ${input.inStock}, now()
    )
    ON CONFLICT (id) DO UPDATE SET
      name                 = ${input.name},
      brand                = ${input.brand},
      solution_slug        = ${input.solutionSlug},
      description          = ${input.description || null},
      image                = ${input.image || null},
      badge                = ${input.badge || null},
      items                = ${items}::jsonb,
      calculated_subtotal  = ${input.calculatedSubtotal},
      package_price        = ${input.packagePrice},
      discount_percent     = ${input.discountPercent},
      install_fee_per_unit = ${input.installFeePerUnit},
      total_units          = ${input.totalUnits},
      in_stock             = ${input.inStock},
      updated_at           = now()
    RETURNING *
  `) as SecurityPackageRow[]
  return toSecurityPackage(rows[0])
}

export async function deletePackage(id: string): Promise<boolean> {
  const rows = (await sql()`
    DELETE FROM security_packages WHERE id = ${id} RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/* ───────────────────── Price negotiations ───────────────────── */

export interface PriceNegotiationInput {
  id: string
  vehicleId: string
  vehicleName: string
  customerName: string
  customerEmail: string
  customerPhone: string
  listedPrice: number
  offeredPrice: number
}

export interface PriceNegotiation {
  id: string
  vehicleId: string
  vehicleName: string
  customerName: string
  customerEmail: string
  customerPhone: string
  listedPrice: number
  offeredPrice: number
  status: string
  approvedPrice: number | null
  createdAt: string
  respondedAt: string | null
}

interface PriceNegotiationRow {
  id: string
  vehicle_id: string
  vehicle_name: string
  customer_name: string
  customer_email: string
  customer_phone: string
  listed_price: string | number
  offered_price: string | number
  status: string
  approved_price: string | number | null
  created_at: string | Date
  responded_at: string | Date | null
}

function toNegotiation(r: PriceNegotiationRow): PriceNegotiation {
  return {
    id: r.id,
    vehicleId: r.vehicle_id,
    vehicleName: r.vehicle_name,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    customerPhone: r.customer_phone,
    listedPrice: Number(r.listed_price),
    offeredPrice: Number(r.offered_price),
    status: r.status,
    approvedPrice: r.approved_price == null ? null : Number(r.approved_price),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : "",
    respondedAt: r.responded_at ? new Date(r.responded_at).toISOString() : null,
  }
}

export async function insertNegotiation(input: PriceNegotiationInput): Promise<void> {
  await createNegotiationsTable()
  await sql()`
    INSERT INTO price_negotiations (
      id, vehicle_id, vehicle_name, customer_name, customer_email,
      customer_phone, listed_price, offered_price, status
    ) VALUES (
      ${input.id}, ${input.vehicleId}, ${input.vehicleName}, ${input.customerName},
      ${input.customerEmail}, ${input.customerPhone}, ${input.listedPrice},
      ${input.offeredPrice}, 'pending'
    )
  `
}

/** All negotiations (newest first), or one by id. */
export async function getNegotiations(id?: string): Promise<PriceNegotiation[]> {
  await createNegotiationsTable()
  const rows = (id
    ? await sql()`SELECT * FROM price_negotiations WHERE id = ${id}`
    : await sql()`SELECT * FROM price_negotiations ORDER BY created_at DESC`) as PriceNegotiationRow[]
  return rows.map(toNegotiation)
}

export async function updateNegotiationStatus(
  id: string,
  status: "approved" | "declined",
  approvedPrice: number | null,
): Promise<PriceNegotiation | null> {
  await createNegotiationsTable()
  const rows = (await sql()`
    UPDATE price_negotiations
    SET status = ${status}, approved_price = ${approvedPrice}, responded_at = now()
    WHERE id = ${id}
    RETURNING *
  `) as PriceNegotiationRow[]
  return rows[0] ? toNegotiation(rows[0]) : null
}

/* ───────────────────── Rental agreements (subscriptions) ───────────────────── */

export interface RentalAgreementInput {
  id: string
  vehicleId: string
  vehicleName: string
  vehicleRego: string
  customerName: string
  customerEmail: string
  customerPhone: string
  listedWeeklyRate: number
  agreedWeeklyRate: number
  bondWeeks: number
  bondAmount: number
  paymentMethod: string
  stripeCustomerId: string
  stripeSubscriptionId: string
  stripePaymentMethodId: string
}

export interface RentalAgreement {
  id: string
  vehicleId: string
  vehicleName: string
  vehicleRego: string
  customerName: string
  customerEmail: string
  customerPhone: string
  listedWeeklyRate: number
  agreedWeeklyRate: number
  bondWeeks: number
  bondAmount: number
  paymentMethod: string
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  stripePaymentMethodId: string | null
  status: string
  startDate: string
  returnDate: string | null
  // Chargeback-protection evidence. Null on rentals created before it existed
  // and on the bank-transfer / lease flows, which never touch Stripe.
  customerAddress: string | null
  licenceNumber: string | null
  licenceState: string | null
  setupIntentId: string | null
  threeDsResult: string | null
  threeDsVersion: string | null
  threeDsFlow: string | null
  termsVersion: string | null
  termsText: string | null
  termsAcceptedAt: string | null
  termsIp: string | null
  termsUserAgent: string | null
  termsTypedName: string | null
  cardholderName: string | null
  nameCheck: string | null
  cardBrand: string | null
  cardLast4: string | null
  /** "none" | "preset" | "recommended" | "custom" — what the renter picked. */
  bondOption: string | null
  /** The vehicle's recommended bond when the renter booked. */
  recommendedBond: number | null
  paymentIntentId: string | null
  /** Bond plan (admin): the bond the renter should end up holding. */
  bondTarget: number | null
  /** Bond paid so far — at checkout, by weekly instalments, or entered by admin. */
  bondPaid: number
  /** Weekly bond instalment added to the rent until bondPaid reaches bondTarget. 0 = none. */
  bondInstalment: number
  /** Weekly billing: "active" | "paused" | "cancelled" (null = not Stripe-billed). */
  billingState: string | null
  /** Set while a weekly charge is unpaid; cleared when it is paid. */
  overdueSince: string | null
  overdueInvoiceId: string | null
  overdueInvoiceUrl: string | null
  /* ── Pre-payment application steps (card / BECS) ── */
  dob: string | null
  licenceExpiry: string | null
  identitySessionId: string | null
  /** pending | processing | requires_input | canceled | verified | mismatch | manual_approved */
  identityStatus: string | null
  /** Which Step-1 details matched the licence Stripe Identity read. No document data is kept. */
  identityChecks: IdentityChecks | null
  identityCheckedAt: string | null
  /** SHA-256 of the exact agreement text the renter signed. */
  agreementHash: string | null
  createdAt: string | null
  detailsUpdatedAt: string | null
  /** The admin booking link (/rent/[token]) this was started from. */
  bookingToken: string | null
  /** When the renter changed the website price themselves at checkout. Null =
   *  any difference from listedWeeklyRate is a price we set. */
  rentChangedAt: string | null
}

export interface IdentityChecks {
  name: boolean
  dob: boolean
  number: boolean
  expiry: boolean
  notExpired: boolean
}

interface RentalAgreementRow {
  booking_token?: string | null
  rent_changed_at?: string | Date | null
  id: string
  vehicle_id: string
  vehicle_name: string
  vehicle_rego: string
  customer_name: string
  customer_email: string
  customer_phone: string
  listed_weekly_rate: string | number
  agreed_weekly_rate: string | number
  bond_weeks: number
  bond_amount: string | number
  payment_method: string | null
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  stripe_payment_method_id: string | null
  status: string
  start_date: string | Date
  return_date: string | Date | null
  // Absent entirely until ensureRentalProtectionSchema() has run.
  customer_address?: string | null
  licence_number?: string | null
  licence_state?: string | null
  setup_intent_id?: string | null
  three_ds_result?: string | null
  three_ds_version?: string | null
  three_ds_flow?: string | null
  terms_version?: string | null
  terms_text?: string | null
  terms_accepted_at?: string | Date | null
  terms_ip?: string | null
  terms_user_agent?: string | null
  terms_typed_name?: string | null
  cardholder_name?: string | null
  name_check?: string | null
  card_brand?: string | null
  card_last4?: string | null
  bond_option?: string | null
  recommended_bond?: string | number | null
  payment_intent_id?: string | null
  bond_target?: string | number | null
  bond_paid?: string | number | null
  bond_instalment?: string | number | null
  billing_state?: string | null
  overdue_since?: string | Date | null
  overdue_invoice_id?: string | null
  overdue_invoice_url?: string | null
  dob?: string | null
  licence_expiry?: string | null
  identity_session_id?: string | null
  identity_status?: string | null
  identity_checks?: string | null
  identity_checked_at?: string | Date | null
  agreement_hash?: string | null
  created_at?: string | Date | null
  details_updated_at?: string | Date | null
}

function toRentalAgreement(r: RentalAgreementRow): RentalAgreement {
  return {
    id: r.id,
    vehicleId: r.vehicle_id,
    vehicleName: r.vehicle_name,
    vehicleRego: r.vehicle_rego,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    customerPhone: r.customer_phone,
    listedWeeklyRate: Number(r.listed_weekly_rate),
    agreedWeeklyRate: Number(r.agreed_weekly_rate),
    bondWeeks: Number(r.bond_weeks),
    bondAmount: Number(r.bond_amount),
    paymentMethod: r.payment_method ?? "",
    stripeCustomerId: r.stripe_customer_id,
    stripeSubscriptionId: r.stripe_subscription_id,
    stripePaymentMethodId: r.stripe_payment_method_id,
    status: r.status,
    startDate: r.start_date ? new Date(r.start_date).toISOString() : "",
    returnDate: r.return_date ? new Date(r.return_date).toISOString() : null,
    customerAddress: r.customer_address ?? null,
    licenceNumber: r.licence_number ?? null,
    licenceState: r.licence_state ?? null,
    setupIntentId: r.setup_intent_id ?? null,
    threeDsResult: r.three_ds_result ?? null,
    threeDsVersion: r.three_ds_version ?? null,
    threeDsFlow: r.three_ds_flow ?? null,
    termsVersion: r.terms_version ?? null,
    termsText: r.terms_text ?? null,
    termsAcceptedAt: r.terms_accepted_at ? new Date(r.terms_accepted_at).toISOString() : null,
    termsIp: r.terms_ip ?? null,
    termsUserAgent: r.terms_user_agent ?? null,
    termsTypedName: r.terms_typed_name ?? null,
    cardholderName: r.cardholder_name ?? null,
    nameCheck: r.name_check ?? null,
    cardBrand: r.card_brand ?? null,
    cardLast4: r.card_last4 ?? null,
    bondOption: r.bond_option ?? null,
    recommendedBond: r.recommended_bond == null ? null : Number(r.recommended_bond),
    paymentIntentId: r.payment_intent_id ?? null,
    bondTarget: r.bond_target == null ? null : Number(r.bond_target),
    bondPaid: Number(r.bond_paid ?? 0),
    bondInstalment: Number(r.bond_instalment ?? 0),
    billingState: r.billing_state ?? null,
    overdueSince: r.overdue_since ? new Date(r.overdue_since).toISOString() : null,
    overdueInvoiceId: r.overdue_invoice_id ?? null,
    overdueInvoiceUrl: r.overdue_invoice_url ?? null,
    dob: r.dob ?? null,
    licenceExpiry: r.licence_expiry ?? null,
    identitySessionId: r.identity_session_id ?? null,
    identityStatus: r.identity_status ?? null,
    identityChecks: r.identity_checks ? (JSON.parse(r.identity_checks) as IdentityChecks) : null,
    identityCheckedAt: r.identity_checked_at ? new Date(r.identity_checked_at).toISOString() : null,
    agreementHash: r.agreement_hash ?? null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    detailsUpdatedAt: r.details_updated_at ? new Date(r.details_updated_at).toISOString() : null,
    bookingToken: r.booking_token ?? null,
    rentChangedAt: r.rent_changed_at ? new Date(r.rent_changed_at).toISOString() : null,
  }
}

export async function insertRentalAgreement(input: RentalAgreementInput): Promise<void> {
  await createRentalAgreementsTable()
  await sql()`
    INSERT INTO rental_agreements (
      id, vehicle_id, vehicle_name, vehicle_rego, customer_name,
      customer_email, customer_phone, listed_weekly_rate, agreed_weekly_rate,
      bond_weeks, bond_amount, payment_method, stripe_customer_id,
      stripe_subscription_id, stripe_payment_method_id, status
    ) VALUES (
      ${input.id}, ${input.vehicleId}, ${input.vehicleName}, ${input.vehicleRego},
      ${input.customerName}, ${input.customerEmail}, ${input.customerPhone},
      ${input.listedWeeklyRate}, ${input.agreedWeeklyRate}, ${input.bondWeeks},
      ${input.bondAmount}, ${input.paymentMethod}, ${input.stripeCustomerId},
      ${input.stripeSubscriptionId}, ${input.stripePaymentMethodId}, 'active'
    )
    ON CONFLICT (id) DO NOTHING
  `
}

let rentalAgreementsReady: Promise<void> | undefined

/**
 * Vehicle ids currently out on rent — any active rental agreement (card/BECS
 * subscription, bank transfer or signed lease). Unpaid pending applications
 * don't count; "Return" in /rental-admin frees the car.
 */
export async function getRentedVehicleIds(): Promise<Set<string>> {
  // This runs on every hub page view, so the CREATE TABLE IF NOT EXISTS is
  // sent once per server instance rather than as an extra round trip each time.
  rentalAgreementsReady ??= createRentalAgreementsTable().catch((err) => {
    rentalAgreementsReady = undefined
    throw err
  })
  await rentalAgreementsReady
  const rows = (await sql()`
    SELECT DISTINCT vehicle_id FROM rental_agreements
    WHERE status IN ('active', 'payment_processing')
  `) as { vehicle_id: string }[]
  return new Set(rows.map((r) => r.vehicle_id))
}

/** Agreements, optionally filtered by status (e.g. "active"). Newest first. */
export async function getRentalAgreements(status?: string): Promise<RentalAgreement[]> {
  await createRentalAgreementsTable()
  const rows = (status
    ? await sql()`
        SELECT * FROM rental_agreements WHERE status = ANY(${status.split(",")})
        ORDER BY start_date DESC
      `
    : await sql()`SELECT * FROM rental_agreements ORDER BY start_date DESC`) as RentalAgreementRow[]
  return rows.map(toRentalAgreement)
}

export async function getRentalAgreement(id: string): Promise<RentalAgreement | null> {
  await createRentalAgreementsTable()
  const rows = (await sql()`
    SELECT * FROM rental_agreements WHERE id = ${id}
  `) as RentalAgreementRow[]
  return rows[0] ? toRentalAgreement(rows[0]) : null
}

export async function markRentalAgreementReturned(
  id: string,
  returnDate: string,
): Promise<RentalAgreement | null> {
  await createRentalAgreementsTable()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET status = 'returned', return_date = ${returnDate}
    WHERE id = ${id}
    RETURNING *
  `) as RentalAgreementRow[]
  return rows[0] ? toRentalAgreement(rows[0]) : null
}

/* ───────────────────── Lease agreements (signed PDF workflow) ───────────────────── */

export interface LeaseAgreementInput {
  renterName: string
  renterAddress: string
  renterDob: string
  licenceNumber: string
  licenceState: string
  renterPhone: string
  renterEmail: string
  vehicleId: string
  rego: string
  make: string
  model: string
  year: string
  vin: string
  odometerStart: string
  weeklyRent: number
  securityDeposit: number
  insuranceAccessFee: number
  startDate: string
  startTime: string
}

export interface LeaseAgreement {
  id: string
  renterName: string
  renterAddress: string
  renterDob: string
  licenceNumber: string
  licenceState: string
  renterPhone: string
  renterEmail: string
  vehicleId: string
  rego: string
  make: string
  model: string
  year: string
  vin: string
  odometerStart: string
  weeklyRent: number
  securityDeposit: number
  insuranceAccessFee: number
  startDate: string
  startTime: string
  status: string
  signatureData: string | null
  signedAt: string | null
  signedIp: string | null
  createdAt: string
  // Card on file for the Insurance Access Fee — saved (SetupIntent, off-session)
  // on the e-sign page before the renter can sign. Null on older agreements.
  stripeCustomerId: string | null
  stripePaymentMethodId: string | null
  setupIntentId: string | null
  cardBrand: string | null
  cardLast4: string | null
  // The mandatory excess consent ticked before signing, exactly as shown.
  excessConsentText: string | null
  /** The fee amount in that consent — the most an accident claim may charge. */
  excessConsentAmount: number | null
  excessConsentAt: string | null
  excessConsentIp: string | null
  excessConsentUserAgent: string | null
}

interface LeaseAgreementRow {
  id: string
  renter_name: string
  renter_address: string | null
  renter_dob: string | null
  licence_number: string | null
  licence_state: string | null
  renter_phone: string | null
  renter_email: string
  vehicle_id: string | null
  rego: string
  make: string | null
  model: string | null
  year: string | null
  vin: string | null
  odometer_start: string | null
  weekly_rent: string | number
  security_deposit: string | number | null
  insurance_access_fee: string | number | null
  start_date: string | null
  start_time: string | null
  status: string
  signature_data: string | null
  signed_at: string | Date | null
  signed_ip: string | null
  created_at: string | Date
  stripe_customer_id?: string | null
  stripe_payment_method_id?: string | null
  setup_intent_id?: string | null
  card_brand?: string | null
  card_last4?: string | null
  excess_consent_text?: string | null
  excess_consent_amount?: string | number | null
  excess_consent_at?: string | Date | null
  excess_consent_ip?: string | null
  excess_consent_user_agent?: string | null
}

function toLeaseAgreement(r: LeaseAgreementRow): LeaseAgreement {
  return {
    id: r.id,
    renterName: r.renter_name,
    renterAddress: r.renter_address ?? "",
    renterDob: r.renter_dob ?? "",
    licenceNumber: r.licence_number ?? "",
    licenceState: r.licence_state ?? "",
    renterPhone: r.renter_phone ?? "",
    renterEmail: r.renter_email,
    vehicleId: r.vehicle_id ?? "",
    rego: r.rego,
    make: r.make ?? "",
    model: r.model ?? "",
    year: r.year ?? "",
    vin: r.vin ?? "",
    odometerStart: r.odometer_start ?? "",
    weeklyRent: Number(r.weekly_rent),
    securityDeposit: Number(r.security_deposit ?? 0),
    insuranceAccessFee: Number(r.insurance_access_fee ?? 0),
    startDate: r.start_date ?? "",
    startTime: r.start_time ?? "",
    status: r.status,
    signatureData: r.signature_data,
    signedAt: r.signed_at ? new Date(r.signed_at).toISOString() : null,
    signedIp: r.signed_ip,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : "",
    stripeCustomerId: r.stripe_customer_id || null,
    stripePaymentMethodId: r.stripe_payment_method_id || null,
    setupIntentId: r.setup_intent_id || null,
    cardBrand: r.card_brand || null,
    cardLast4: r.card_last4 || null,
    excessConsentText: r.excess_consent_text || null,
    excessConsentAmount: r.excess_consent_amount == null ? null : Number(r.excess_consent_amount),
    excessConsentAt: r.excess_consent_at ? new Date(r.excess_consent_at).toISOString() : null,
    excessConsentIp: r.excess_consent_ip || null,
    excessConsentUserAgent: r.excess_consent_user_agent || null,
  }
}

function newLeaseAgreementId(): string {
  // This id is the whole secret in the emailed /sign-agreement link, and the
  // agreement holds licence, DOB and address — so it must be unguessable.
  return `agr-${crypto.randomUUID()}`
}

export async function createLeaseAgreement(
  input: LeaseAgreementInput,
): Promise<LeaseAgreement> {
  await ensureLeaseSchema()
  const id = newLeaseAgreementId()
  const rows = (await sql()`
    INSERT INTO lease_agreements (
      id, renter_name, renter_address, renter_dob, licence_number,
      licence_state, renter_phone, renter_email, vehicle_id, rego,
      make, model, year, vin, odometer_start, weekly_rent,
      security_deposit, insurance_access_fee, start_date, start_time, status
    ) VALUES (
      ${id}, ${input.renterName}, ${input.renterAddress || null},
      ${input.renterDob || null}, ${input.licenceNumber || null},
      ${input.licenceState || null}, ${input.renterPhone || null},
      ${input.renterEmail}, ${input.vehicleId || null}, ${input.rego},
      ${input.make || null}, ${input.model || null}, ${input.year || null},
      ${input.vin || null}, ${input.odometerStart || null}, ${input.weeklyRent},
      ${input.securityDeposit || 0}, ${input.insuranceAccessFee || 0},
      ${input.startDate || null}, ${input.startTime || null}, 'pending_signature'
    )
    RETURNING *
  `) as LeaseAgreementRow[]
  return toLeaseAgreement(rows[0])
}

/** All lease agreements, newest first. */
export async function getLeaseAgreements(): Promise<LeaseAgreement[]> {
  await ensureLeaseSchema()
  const rows = (await sql()`
    SELECT * FROM lease_agreements ORDER BY created_at DESC
  `) as LeaseAgreementRow[]
  return rows.map(toLeaseAgreement)
}

export async function getLeaseAgreement(id: string): Promise<LeaseAgreement | null> {
  await ensureLeaseSchema()
  const rows = (await sql()`
    SELECT * FROM lease_agreements WHERE id = ${id}
  `) as LeaseAgreementRow[]
  return rows[0] ? toLeaseAgreement(rows[0]) : null
}

export async function signLeaseAgreement(
  id: string,
  signatureDataUrl: string,
  signedIp: string | null,
  consent: { text: string; amount: number; userAgent: string },
): Promise<LeaseAgreement | null> {
  await ensureLeaseSchema()
  // Only an unsigned agreement with a card on file can be signed, and the
  // excess consent is stamped in the same statement as the signature.
  const rows = (await sql()`
    UPDATE lease_agreements
    SET status = 'signed', signature_data = ${signatureDataUrl},
        signed_at = now(), signed_ip = ${signedIp},
        excess_consent_text = ${consent.text}, excess_consent_amount = ${consent.amount},
        excess_consent_at = now(),
        excess_consent_ip = ${signedIp}, excess_consent_user_agent = ${consent.userAgent}
    WHERE id = ${id} AND status <> 'signed'
      AND COALESCE(stripe_payment_method_id, '') <> ''
    RETURNING *
  `) as LeaseAgreementRow[]
  return rows[0] ? toLeaseAgreement(rows[0]) : null
}

let leaseSchema: Promise<void> | null = null

/**
 * lease_agreements plus the card-on-file / excess-consent columns. Memoised
 * per server instance like ensureRentalProtectionSchema.
 */
export function ensureLeaseSchema(): Promise<void> {
  leaseSchema ??= (async () => {
    const db = sql()
    await createLeaseAgreementsTable()
    for (const col of [
      "stripe_customer_id TEXT",
      "stripe_payment_method_id TEXT",
      "setup_intent_id TEXT",
      "card_brand TEXT",
      "card_last4 TEXT",
      "excess_consent_text TEXT",
      "excess_consent_amount NUMERIC",
      "excess_consent_at TIMESTAMPTZ",
      "excess_consent_ip TEXT",
      "excess_consent_user_agent TEXT",
    ]) {
      // Fixed literals above, never user input.
      await db.query(`ALTER TABLE lease_agreements ADD COLUMN IF NOT EXISTS ${col}`)
    }
  })().catch((e) => {
    leaseSchema = null
    throw e
  })
  return leaseSchema
}

/** The Stripe Customer + SetupIntent issued for an unsigned agreement's card step. */
export async function setLeaseSetupIntent(
  id: string,
  customerId: string,
  setupIntentId: string,
): Promise<void> {
  await ensureLeaseSchema()
  await sql()`
    UPDATE lease_agreements
    SET stripe_customer_id = ${customerId}, setup_intent_id = ${setupIntentId}
    WHERE id = ${id} AND status <> 'signed'
  `
}

/** Records the verified card on an unsigned agreement. */
export async function saveLeaseCard(
  id: string,
  card: { customerId: string; paymentMethodId: string; brand: string | null; last4: string | null },
): Promise<boolean> {
  await ensureLeaseSchema()
  const rows = (await sql()`
    UPDATE lease_agreements
    SET stripe_customer_id = ${card.customerId},
        stripe_payment_method_id = ${card.paymentMethodId},
        card_brand = ${card.brand}, card_last4 = ${card.last4}
    WHERE id = ${id} AND status <> 'signed'
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/* ───────────────────── Chargeback protection ───────────────────── */
//
// Evidence gathered across the card / BECS rental flow so a chargeback can be
// fought: the pending application (with licence images), the customer's
// acceptance of the weekly charge, the 3D Secure outcome, handover and return
// checklists, emails sent, and the disputes themselves.

let protectionSchema: Promise<void> | null = null

/**
 * New tables plus the extra rental_agreements columns. Memoised per server
 * instance — the ALTERs are idempotent but each one is an HTTP round trip, so
 * they should not run on every query. Also run by /api/db/setup.
 */
export function ensureRentalProtectionSchema(): Promise<void> {
  protectionSchema ??= migrateRentalProtection().catch((e) => {
    protectionSchema = null // let the next request retry
    throw e
  })
  return protectionSchema
}

async function migrateRentalProtection(): Promise<void> {
  const db = sql()
  await createRentalAgreementsTable()
  const columns = [
    "customer_address TEXT",
    "licence_number TEXT",
    "licence_state TEXT",
    "setup_intent_id TEXT",
    "three_ds_result TEXT",
    "three_ds_version TEXT",
    "three_ds_flow TEXT",
    "terms_version TEXT",
    "terms_text TEXT",
    "terms_accepted_at TIMESTAMPTZ",
    "terms_ip TEXT",
    "terms_user_agent TEXT",
    "terms_typed_name TEXT",
    "cardholder_name TEXT",
    "name_check TEXT",
    "card_brand TEXT",
    "card_last4 TEXT",
    "reminder_period_end BIGINT",
    "bond_option TEXT",
    "recommended_bond NUMERIC",
    "payment_intent_id TEXT",
    "bond_target NUMERIC",
    "bond_paid NUMERIC",
    "bond_instalment NUMERIC",
    "billing_state TEXT",
    "overdue_since TIMESTAMPTZ",
    "overdue_invoice_id TEXT",
    "overdue_invoice_url TEXT",
    "dob TEXT",
    "licence_expiry TEXT",
    "identity_session_id TEXT",
    "identity_status TEXT",
    "identity_checks TEXT",
    "identity_checked_at TIMESTAMPTZ",
    "agreement_hash TEXT",
    "details_updated_at TIMESTAMPTZ",
    "booking_token TEXT",
    "rent_changed_at TIMESTAMPTZ",
    "created_at TIMESTAMPTZ NOT NULL DEFAULT now()",
  ]
  // One statement, not one per column: this runs on every cold start, and the
  // Stripe webhook has to answer quickly. Fixed literals above, never user input.
  await db.query(
    `ALTER TABLE rental_agreements ${columns.map((c) => `ADD COLUMN IF NOT EXISTS ${c}`).join(", ")}`,
  )
  await db`
    CREATE INDEX IF NOT EXISTS rental_agreements_customer_idx
    ON rental_agreements (stripe_customer_id)
  `
  await db`
    CREATE TABLE IF NOT EXISTS trusted_renters (
      email      TEXT PRIMARY KEY,
      note       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  // Licence images, checklist photos, signatures and built evidence packs.
  // Stored in Postgres (base64) rather than public blob storage: these are
  // identity documents, and are only ever served through an admin-only route.
  await db`
    CREATE TABLE IF NOT EXISTS rental_files (
      id           TEXT PRIMARY KEY,
      rental_id    TEXT NOT NULL,
      kind         TEXT NOT NULL,
      filename     TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes   INTEGER NOT NULL,
      data         TEXT NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`CREATE INDEX IF NOT EXISTS rental_files_rental_idx ON rental_files (rental_id)`
  await db`
    CREATE TABLE IF NOT EXISTS rental_evidence (
      id                TEXT PRIMARY KEY,
      rental_id         TEXT NOT NULL,
      kind              TEXT NOT NULL,
      recorded_at       TIMESTAMPTZ NOT NULL,
      odometer          INTEGER,
      fuel              TEXT,
      photo_ids         JSONB NOT NULL DEFAULT '[]'::jsonb,
      signature_file_id TEXT,
      signed_name       TEXT,
      amount_owed       NUMERIC,
      notes             TEXT,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (rental_id, kind)
    )
  `
  await db`
    CREATE TABLE IF NOT EXISTS disputes (
      id                    TEXT PRIMARY KEY,
      rental_id             TEXT,
      charge_id             TEXT,
      customer_name         TEXT,
      amount                NUMERIC NOT NULL,
      currency              TEXT NOT NULL DEFAULT 'aud',
      reason                TEXT,
      status                TEXT NOT NULL,
      due_by                TIMESTAMPTZ,
      evidence_status       TEXT NOT NULL DEFAULT 'none',
      evidence_pack_file_id TEXT,
      evidence_summary      JSONB,
      evidence_built_at     TIMESTAMPTZ,
      evidence_submitted_at TIMESTAMPTZ,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`
    CREATE TABLE IF NOT EXISTS rental_email_log (
      id         TEXT PRIMARY KEY,
      rental_id  TEXT NOT NULL,
      kind       TEXT NOT NULL,
      recipient  TEXT NOT NULL,
      subject    TEXT NOT NULL,
      sent_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`CREATE INDEX IF NOT EXISTS rental_email_log_rental_idx ON rental_email_log (rental_id)`
  // One row per paid weekly invoice. The primary key makes invoice.paid
  // idempotent: Stripe can deliver it more than once, but bond_paid only
  // moves (and receipts only go out) for the first delivery.
  await db`
    CREATE TABLE IF NOT EXISTS rental_invoices (
      invoice_id  TEXT PRIMARY KEY,
      rental_id   TEXT NOT NULL,
      rent        NUMERIC NOT NULL,
      bond        NUMERIC NOT NULL,
      total       NUMERIC NOT NULL,
      paid_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `
  await db`CREATE INDEX IF NOT EXISTS rental_invoices_rental_idx ON rental_invoices (rental_id)`
}

function shortId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`
}

/* ── Pending application → active rental ── */

export interface PendingRentalInput extends RentalAgreementInput {
  customerAddress: string
  licenceNumber: string
  licenceState: string
  setupIntentId: string
  bondOption: string
  recommendedBond: number
  paymentIntentId: string
  bookingToken: string | null
  /** The renter typed in a different rent from the website price. */
  rentChanged: boolean
}

/**
 * The card / BECS application before any money moves. `id` doubles as the
 * customer's only credential for uploading their licence and accepting the
 * terms, so it must come from newRentalId() (unguessable).
 */
export async function createPendingRental(input: PendingRentalInput): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    INSERT INTO rental_agreements (
      id, vehicle_id, vehicle_name, vehicle_rego, customer_name,
      customer_email, customer_phone, listed_weekly_rate, agreed_weekly_rate,
      bond_weeks, bond_amount, payment_method, stripe_customer_id,
      stripe_subscription_id, stripe_payment_method_id, status,
      customer_address, licence_number, licence_state, setup_intent_id,
      bond_option, recommended_bond, payment_intent_id, booking_token,
      rent_changed_at
    ) VALUES (
      ${input.id}, ${input.vehicleId}, ${input.vehicleName}, ${input.vehicleRego},
      ${input.customerName}, ${input.customerEmail}, ${input.customerPhone},
      ${input.listedWeeklyRate}, ${input.agreedWeeklyRate}, ${input.bondWeeks},
      ${input.bondAmount}, ${input.paymentMethod}, ${input.stripeCustomerId},
      '', '', 'pending_payment',
      ${input.customerAddress}, ${input.licenceNumber}, ${input.licenceState},
      ${input.setupIntentId},
      ${input.bondOption}, ${input.recommendedBond}, ${input.paymentIntentId},
      ${input.bookingToken}, ${input.rentChanged ? new Date().toISOString() : null}
    )
  `
}

export function newRentalId(): string {
  return shortId("rent")
}

export async function recordTermsAcceptance(
  id: string,
  t: { version: string; text: string; ip: string | null; userAgent: string; typedName: string },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET terms_version = ${t.version}, terms_text = ${t.text},
        terms_accepted_at = now(), terms_ip = ${t.ip},
        terms_user_agent = ${t.userAgent}, terms_typed_name = ${t.typedName}
    WHERE id = ${id} AND status = 'pending_payment'
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

export interface RentalActivation {
  paymentMethod: string
  stripeSubscriptionId: string
  stripePaymentMethodId: string
  threeDsResult: string | null
  threeDsVersion: string | null
  threeDsFlow: string | null
  cardholderName: string | null
  nameCheck: string
  cardBrand: string | null
  cardLast4: string | null
}

/**
 * pending_payment / payment_processing → active. Returns false if another
 * caller (the browser or the webhook) already activated it, so receipts are
 * sent exactly once.
 */
export async function activatePendingRental(id: string, a: RentalActivation): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET status = 'active', start_date = now(),
        payment_method = ${a.paymentMethod},
        stripe_subscription_id = ${a.stripeSubscriptionId},
        stripe_payment_method_id = ${a.stripePaymentMethodId},
        three_ds_result = ${a.threeDsResult}, three_ds_version = ${a.threeDsVersion},
        three_ds_flow = ${a.threeDsFlow}, cardholder_name = ${a.cardholderName},
        name_check = ${a.nameCheck}, card_brand = ${a.cardBrand}, card_last4 = ${a.cardLast4},
        billing_state = ${a.stripeSubscriptionId ? "active" : null},
        bond_paid = bond_amount,
        bond_target = GREATEST(COALESCE(recommended_bond, 0), bond_amount)
    WHERE id = ${id} AND status IN ('pending_payment', 'payment_processing')
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * A BECS debit has been submitted and is clearing (2–3 business days).
 * Returns false if it was already marked, so the email goes once.
 */
export async function markRentalProcessing(
  id: string,
  paymentMethod: string,
  paymentMethodId: string | null,
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET status = 'payment_processing', payment_method = ${paymentMethod},
        stripe_payment_method_id = COALESCE(${paymentMethodId}, stripe_payment_method_id)
    WHERE id = ${id} AND status = 'pending_payment'
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/** A BECS debit that bounced after processing. Returns false if already marked. */
export async function markRentalPaymentFailed(id: string): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements SET status = 'payment_failed'
    WHERE id = ${id} AND status IN ('pending_payment', 'payment_processing')
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * Applications abandoned before payment still hold licence images. Drop them
 * after a week rather than keeping identity documents for people who never
 * rented. `isUnpaid` asks Stripe first: a booking that was paid while our
 * webhook was down still says "pending_payment" and must not be deleted.
 */
export async function purgeAbandonedApplications(
  isUnpaid: (r: RentalAgreement) => Promise<boolean>,
): Promise<void> {
  await ensureRentalProtectionSchema()
  await ensureBookingLinks()
  // A booking link can be valid for longer than 7 days: keep its progress.
  const rows = (await sql()`
    SELECT * FROM rental_agreements r
    WHERE status IN ('pending_payment', 'payment_failed') AND created_at < now() - INTERVAL '7 days'
      AND NOT EXISTS (
        SELECT 1 FROM booking_links l
        WHERE l.token = r.booking_token AND l.expires_at > now() AND l.cancelled_at IS NULL
      )
    ORDER BY created_at LIMIT 20
  `) as RentalAgreementRow[]
  for (const row of rows) {
    const r = toRentalAgreement(row)
    if (!(await isUnpaid(r).catch(() => false))) {
      console.error("Old unfinished booking kept — check it in Stripe:", r.id, r.stripeCustomerId)
      continue
    }
    const gone = (await sql()`
      DELETE FROM rental_agreements
      WHERE id = ${r.id} AND status IN ('pending_payment', 'payment_failed')
      RETURNING id
    `) as { id: string }[]
    if (gone.length) await sql()`DELETE FROM rental_files WHERE rental_id = ${r.id}`
  }
}

export async function getRentalByStripeCustomer(
  customerId: string,
): Promise<RentalAgreement | null> {
  await ensureRentalProtectionSchema()
  // Pending rows are included on purpose: the first weekly charge succeeds
  // (and its webhook fires) moments before start-subscription activates the
  // rental. Each application gets its own Stripe customer, so this is unique.
  const rows = (await sql()`
    SELECT * FROM rental_agreements
    WHERE stripe_customer_id = ${customerId}
    ORDER BY start_date DESC LIMIT 1
  `) as RentalAgreementRow[]
  return rows[0] ? toRentalAgreement(rows[0]) : null
}

/* ── Pre-payment application (details → identity → sign → pay) ── */

export interface ApplicationDetails {
  customerName: string
  customerEmail: string
  customerPhone: string
  customerAddress: string
  dob: string
  licenceState: string
  licenceNumber: string
  licenceExpiry: string
}

export async function createApplication(
  input: ApplicationDetails & {
    id: string
    vehicleId: string
    vehicleName: string
    vehicleRego: string
    listedWeeklyRate: number
    agreedWeeklyRate: number
    bookingToken: string | null
  },
): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    INSERT INTO rental_agreements (
      id, vehicle_id, vehicle_name, vehicle_rego, customer_name, customer_email,
      customer_phone, listed_weekly_rate, agreed_weekly_rate, bond_weeks, bond_amount,
      payment_method, stripe_customer_id, stripe_subscription_id, stripe_payment_method_id,
      status, customer_address, licence_number, licence_state, dob, licence_expiry,
      details_updated_at, booking_token
    ) VALUES (
      ${input.id}, ${input.vehicleId}, ${input.vehicleName}, ${input.vehicleRego},
      ${input.customerName}, ${input.customerEmail}, ${input.customerPhone},
      ${input.listedWeeklyRate}, ${input.agreedWeeklyRate}, 0, 0,
      '', '', '', '', 'pending_payment', ${input.customerAddress}, ${input.licenceNumber},
      ${input.licenceState}, ${input.dob}, ${input.licenceExpiry}, now(), ${input.bookingToken}
    )
  `
}

/**
 * Changing details after signing voids the signature (the signed text names
 * them) — the renter signs again. Changing anything the licence scan was
 * checked against puts the result back to "processing" in the same statement,
 * so an old pass can never cover new details; the caller re-checks it.
 * `openPaymentIntent` = the unpaid PaymentIntent the caller has just cancelled.
 */
export async function updateApplicationDetails(
  id: string,
  d: ApplicationDetails,
  openPaymentIntent: string,
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements SET
      identity_status = CASE
        WHEN (customer_name, dob, licence_state, licence_number, licence_expiry) IS NOT DISTINCT FROM
             (${d.customerName}, ${d.dob}, ${d.licenceState}, ${d.licenceNumber}, ${d.licenceExpiry})
        THEN identity_status
        WHEN COALESCE(identity_session_id, '') = '' THEN NULL
        ELSE 'processing' END,
      identity_checks = CASE
        WHEN (customer_name, dob, licence_state, licence_number, licence_expiry) IS NOT DISTINCT FROM
             (${d.customerName}, ${d.dob}, ${d.licenceState}, ${d.licenceNumber}, ${d.licenceExpiry})
        THEN identity_checks ELSE NULL END,
      customer_name = ${d.customerName}, customer_email = ${d.customerEmail},
      customer_phone = ${d.customerPhone}, customer_address = ${d.customerAddress},
      dob = ${d.dob}, licence_state = ${d.licenceState}, licence_number = ${d.licenceNumber},
      licence_expiry = ${d.licenceExpiry}, details_updated_at = now(), payment_intent_id = NULL,
      terms_text = NULL, terms_accepted_at = NULL, terms_typed_name = NULL,
      terms_ip = NULL, terms_user_agent = NULL, terms_version = NULL, agreement_hash = NULL
    WHERE id = ${id} AND status = 'pending_payment'
      AND COALESCE(payment_intent_id, '') = ${openPaymentIntent}
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

export async function setIdentitySession(id: string, sessionId: string): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    UPDATE rental_agreements
    SET identity_session_id = ${sessionId}, identity_status = 'pending',
        identity_checks = NULL, identity_checked_at = NULL
    WHERE id = ${id}
  `
}

/** `r` = the application as it was when its details were compared with the scan. */
export async function setIdentityResult(
  r: RentalAgreement,
  status: string,
  checks: IdentityChecks | null,
): Promise<void> {
  await ensureRentalProtectionSchema()
  // Only for the session and the details that were actually compared: a stale
  // webhook, or details edited while Stripe was answering, must not count.
  await sql()`
    UPDATE rental_agreements
    SET identity_status = ${status},
        identity_checks = ${checks ? JSON.stringify(checks) : null},
        identity_checked_at = now()
    WHERE id = ${r.id} AND identity_session_id = ${r.identitySessionId}
      AND date_trunc('milliseconds', details_updated_at) IS NOT DISTINCT FROM ${r.detailsUpdatedAt}::timestamptz
      AND COALESCE(identity_status, '') <> 'manual_approved'
  `
}

export async function approveIdentityManually(id: string): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET identity_status = 'manual_approved', identity_checked_at = now()
    WHERE id = ${id} AND status = 'pending_payment'
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/** False if the application (or the details the text was built from) changed meanwhile. */
export async function recordSignature(
  r: RentalAgreement,
  sig: { version: string; text: string; hash: string; typedName: string; ip: string | null; userAgent: string },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET terms_version = ${sig.version}, terms_text = ${sig.text}, agreement_hash = ${sig.hash},
        terms_typed_name = ${sig.typedName}, terms_ip = ${sig.ip},
        terms_user_agent = ${sig.userAgent}, terms_accepted_at = now()
    WHERE id = ${r.id} AND status = 'pending_payment'
      AND date_trunc('milliseconds', details_updated_at) IS NOT DISTINCT FROM ${r.detailsUpdatedAt}::timestamptz
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/** Step 5: the Stripe customer + PaymentIntent for today's total. False if the signature was voided. */
export async function attachCheckout(
  id: string,
  c: {
    stripeCustomerId: string
    paymentIntentId: string
    bondOption: string
    bondAmount: number
    recommendedBond: number
    listedWeeklyRate: number
    agreedWeeklyRate: number
  },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET stripe_customer_id = ${c.stripeCustomerId}, payment_intent_id = ${c.paymentIntentId},
        bond_option = ${c.bondOption}, bond_amount = ${c.bondAmount},
        recommended_bond = ${c.recommendedBond}, listed_weekly_rate = ${c.listedWeeklyRate},
        agreed_weekly_rate = ${c.agreedWeeklyRate}
    WHERE id = ${id} AND status = 'pending_payment' AND agreement_hash IS NOT NULL
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * The renter changed the weekly rent before paying. Whatever they had agreed
 * to at the old rent is cleared; `resign` (verification mode) also drops the
 * payment so they go back through signing. False = paid or replaced meanwhile.
 */
export async function changePendingRent(
  id: string,
  c: { paymentIntentId: string; weeklyRate: number; resign: boolean },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET agreed_weekly_rate = ${c.weeklyRate},
        rent_changed_at = CASE WHEN listed_weekly_rate = ${c.weeklyRate} THEN NULL ELSE now() END,
        payment_intent_id = CASE WHEN ${c.resign} THEN NULL ELSE payment_intent_id END,
        details_updated_at = CASE WHEN ${c.resign} THEN now() ELSE details_updated_at END,
        terms_text = NULL, terms_accepted_at = NULL, terms_typed_name = NULL,
        terms_ip = NULL, terms_user_agent = NULL, terms_version = NULL, agreement_hash = NULL
    WHERE id = ${id} AND status = 'pending_payment' AND payment_intent_id = ${c.paymentIntentId}
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/** Bank-transfer path: the verified + signed application becomes the active rental. */
export async function activateBankTransferApplication(
  id: string,
  b: { bondAmount: number },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  // The weekly rate stays the one signed for; the bond is what the renter
  // says they transferred (the owner reconciles it against the bank account).
  const rows = (await sql()`
    UPDATE rental_agreements
    SET status = 'active', start_date = now(), payment_method = 'bank-transfer',
        bond_amount = ${b.bondAmount}
    WHERE id = ${id} AND status = 'pending_payment' AND terms_accepted_at IS NOT NULL
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/* ── Booking links (/rent/[token]) ── */

export interface BookingLink {
  token: string
  vehicleId: string
  weeklyRate: number
  /** "fixed" = bond set by admin; "choose" = renter picks (normal options). */
  bondMode: "fixed" | "choose"
  bondFixed: number | null
  customerName: string | null
  customerPhone: string | null
  customerEmail: string | null
  expiresAt: string
  createdAt: string
  /** First time a customer (not a logged-in admin) opened it. */
  openedAt: string | null
  cancelledAt: string | null
}

interface BookingLinkRow {
  token: string
  vehicle_id: string
  weekly_rate: string | number
  bond_mode: string
  bond_fixed: string | number | null
  customer_name: string | null
  customer_phone: string | null
  customer_email?: string | null
  expires_at: string | Date
  created_at: string | Date
  opened_at?: string | Date | null
  cancelled_at?: string | Date | null
}

let bookingLinksReady: Promise<void> | null = null
function ensureBookingLinks(): Promise<void> {
  bookingLinksReady ??= (async () => {
    await sql()`
      CREATE TABLE IF NOT EXISTS booking_links (
        token          TEXT PRIMARY KEY,
        vehicle_id     TEXT NOT NULL,
        weekly_rate    NUMERIC NOT NULL,
        bond_mode      TEXT NOT NULL,
        bond_fixed     NUMERIC,
        customer_name  TEXT,
        customer_phone TEXT,
        expires_at     TIMESTAMPTZ NOT NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `
    await sql()`
      ALTER TABLE booking_links
        ADD COLUMN IF NOT EXISTS customer_email TEXT,
        ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ
    `
  })().catch((e) => {
    bookingLinksReady = null
    throw e
  })
  return bookingLinksReady
}

function toBookingLink(r: BookingLinkRow): BookingLink {
  return {
    token: r.token,
    vehicleId: r.vehicle_id,
    weeklyRate: Number(r.weekly_rate),
    bondMode: r.bond_mode === "fixed" ? "fixed" : "choose",
    bondFixed: r.bond_fixed == null ? null : Number(r.bond_fixed),
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    customerEmail: r.customer_email ?? null,
    expiresAt: new Date(r.expires_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
    openedAt: r.opened_at ? new Date(r.opened_at).toISOString() : null,
    cancelledAt: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
  }
}

export async function createBookingLink(
  input: Omit<BookingLink, "token" | "createdAt" | "expiresAt" | "openedAt" | "cancelledAt"> & { days: number },
): Promise<BookingLink> {
  await ensureBookingLinks()
  // 24 random bytes, URL-safe: the token is the only credential for the price.
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")
  const rows = (await sql()`
    INSERT INTO booking_links
      (token, vehicle_id, weekly_rate, bond_mode, bond_fixed, customer_name, customer_phone, customer_email, expires_at)
    VALUES (
      ${token}, ${input.vehicleId}, ${input.weeklyRate}, ${input.bondMode}, ${input.bondFixed},
      ${input.customerName}, ${input.customerPhone}, ${input.customerEmail}, now() + make_interval(days => ${input.days})
    )
    RETURNING *
  `) as BookingLinkRow[]
  return toBookingLink(rows[0])
}

/**
 * The link as stored, whatever its state. Whether it can still be used is
 * decided in one place: openBookingLink() in lib/booking-links-server.ts.
 */
export async function getBookingLink(token: string): Promise<BookingLink | null> {
  if (!token || token.length > 100) return null
  await ensureBookingLinks()
  const rows = (await sql()`SELECT * FROM booking_links WHERE token = ${token}`) as BookingLinkRow[]
  return rows[0] ? toBookingLink(rows[0]) : null
}

/** Newest first, for the admin list. */
export async function listBookingLinks(): Promise<BookingLink[]> {
  await ensureBookingLinks()
  const rows = (await sql()`
    SELECT * FROM booking_links ORDER BY created_at DESC LIMIT 200
  `) as BookingLinkRow[]
  return rows.map(toBookingLink)
}

/** Bookings started from these links, newest first. */
export async function getRentalsForLinks(tokens: string[]): Promise<RentalAgreement[]> {
  if (!tokens.length) return []
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_agreements WHERE booking_token = ANY(${tokens}) ORDER BY created_at DESC
  `) as RentalAgreementRow[]
  return rows.map(toRentalAgreement)
}

/** Returns the link the first time a customer opens it, else null. */
export async function markBookingLinkOpened(token: string): Promise<BookingLink | null> {
  if (!token || token.length > 100) return null
  await ensureBookingLinks()
  const rows = (await sql()`
    UPDATE booking_links SET opened_at = now()
    WHERE token = ${token} AND opened_at IS NULL AND cancelled_at IS NULL AND expires_at > now()
    RETURNING *
  `) as BookingLinkRow[]
  return rows[0] ? toBookingLink(rows[0]) : null
}

export async function setBookingLinkEmail(token: string, email: string): Promise<void> {
  await ensureBookingLinks()
  await sql()`UPDATE booking_links SET customer_email = ${email} WHERE token = ${token}`
}

/** Kept (not deleted) so the admin list still shows what happened to it. */
export async function cancelBookingLink(token: string): Promise<void> {
  await ensureBookingLinks()
  await sql()`UPDATE booking_links SET cancelled_at = COALESCE(cancelled_at, now()) WHERE token = ${token}`
}

/** Bank transfers without licence verification insert the rental directly. */
export async function setRentalBookingToken(id: string, token: string): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`UPDATE rental_agreements SET booking_token = ${token} WHERE id = ${id}`
}

/* ── Weekly billing ── */

export async function getRentalBySubscription(subscriptionId: string): Promise<RentalAgreement | null> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_agreements WHERE stripe_subscription_id = ${subscriptionId} LIMIT 1
  `) as RentalAgreementRow[]
  return rows[0] ? toRentalAgreement(rows[0]) : null
}

export async function updateBondPlan(
  id: string,
  p: { target: number; paid: number; instalment: number; paidWas: number },
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  // `paidWas` = the bond paid the admin was looking at. If a weekly charge has
  // added an instalment since, saving would wipe it — return false instead.
  const rows = (await sql()`
    UPDATE rental_agreements
    SET bond_target = ${p.target}, bond_paid = ${p.paid}, bond_instalment = ${p.instalment}
    WHERE id = ${id} AND COALESCE(bond_paid, 0) = ${p.paidWas}
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * Links a newly started subscription to an active rental, only if the rental
 * still has the subscription id it had when we started (`previous`, "" = none).
 * False means someone else linked one first.
 */
export async function linkRentalSubscription(
  id: string,
  previous: string,
  subscriptionId: string,
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET stripe_subscription_id = ${subscriptionId}, billing_state = 'active'
    WHERE id = ${id} AND status = 'active'
      AND COALESCE(stripe_subscription_id, '') IN (${previous}, ${subscriptionId})
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * Records a paid weekly invoice and adds its bond instalment to bond_paid,
 * in one statement. `stillUnpaid` is another weekly invoice the renter still
 * owes, which keeps the rental overdue. Returns false if already recorded.
 */
export async function recordRentalInvoice(
  rentalId: string,
  invoiceId: string,
  rent: number,
  bond: number,
  total: number,
  stillUnpaid: { invoiceId: string; url: string | null; since: Date } | null = null,
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    WITH ins AS (
      INSERT INTO rental_invoices (invoice_id, rental_id, rent, bond, total)
      VALUES (${invoiceId}, ${rentalId}, ${rent}, ${bond}, ${total})
      ON CONFLICT (invoice_id) DO NOTHING
      RETURNING invoice_id
    )
    UPDATE rental_agreements
    SET bond_paid = COALESCE(bond_paid, 0) + ${bond},
        overdue_since = ${stillUnpaid?.since.toISOString() ?? null},
        overdue_invoice_id = ${stillUnpaid?.invoiceId ?? null},
        overdue_invoice_url = ${stillUnpaid?.url ?? null}
    WHERE id = ${rentalId} AND EXISTS (SELECT 1 FROM ins)
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * Marks a rental overdue for an unpaid weekly invoice. Returns true the first
 * time a given invoice fails (so the renter is emailed once per invoice, not
 * on every automatic retry). A retry of an older invoice while a newer one is
 * also unpaid changes nothing, so two unpaid weeks don't re-send each other's emails.
 */
export async function markRentalOverdue(
  id: string,
  invoiceId: string,
  url: string | null,
  since: Date,
  isRetry: boolean,
): Promise<boolean> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    UPDATE rental_agreements
    SET overdue_since = COALESCE(overdue_since, ${since.toISOString()}),
        overdue_invoice_id = ${invoiceId}, overdue_invoice_url = ${url}
    WHERE id = ${id} AND overdue_invoice_id IS DISTINCT FROM ${invoiceId}
      AND (overdue_since IS NULL OR ${!isRetry})
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

export async function setRentalBilling(
  id: string,
  b: { billingState?: string; weeklyRate?: number },
): Promise<void> {
  await ensureRentalProtectionSchema()
  if (b.billingState !== undefined) {
    await sql()`UPDATE rental_agreements SET billing_state = ${b.billingState} WHERE id = ${id}`
  }
  if (b.weeklyRate !== undefined) {
    await sql()`UPDATE rental_agreements SET agreed_weekly_rate = ${b.weeklyRate} WHERE id = ${id}`
  }
}

export async function getRentalInvoices(
  rentalId: string,
): Promise<{ invoiceId: string; rent: number; bond: number; total: number; paidAt: string }[]> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_invoices WHERE rental_id = ${rentalId} ORDER BY paid_at DESC
  `) as { invoice_id: string; rent: string; bond: string; total: string; paid_at: string | Date }[]
  return rows.map((r) => ({
    invoiceId: r.invoice_id,
    rent: Number(r.rent),
    bond: Number(r.bond),
    total: Number(r.total),
    paidAt: new Date(r.paid_at).toISOString(),
  }))
}

/** Active Stripe-billed rentals with the billing period their last reminder covered. */
export async function getStripeRentalsForReminder(): Promise<
  (RentalAgreement & { reminderPeriodEnd: number | null })[]
> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_agreements
    WHERE status = 'active' AND stripe_subscription_id <> ''
  `) as (RentalAgreementRow & { reminder_period_end: string | number | null })[]
  return rows.map((r) => ({
    ...toRentalAgreement(r),
    reminderPeriodEnd: r.reminder_period_end == null ? null : Number(r.reminder_period_end),
  }))
}

export async function markRentalReminderPeriod(id: string, periodEnd: number): Promise<void> {
  await sql()`
    UPDATE rental_agreements SET reminder_period_end = ${periodEnd} WHERE id = ${id}
  `
}

/* ── Trusted renters (the only people offered BECS direct debit) ── */

export interface TrustedRenter {
  email: string
  note: string
  createdAt: string
}

export async function getTrustedRenters(): Promise<TrustedRenter[]> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM trusted_renters ORDER BY created_at DESC
  `) as { email: string; note: string | null; created_at: string | Date }[]
  return rows.map((r) => ({
    email: r.email,
    note: r.note ?? "",
    createdAt: new Date(r.created_at).toISOString(),
  }))
}

export async function isTrustedRenter(email: string): Promise<boolean> {
  if (!email) return false
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT 1 FROM trusted_renters WHERE email = ${email.trim().toLowerCase()}
  `) as unknown[]
  return rows.length > 0
}

export async function addTrustedRenter(email: string, note: string): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    INSERT INTO trusted_renters (email, note) VALUES (${email.trim().toLowerCase()}, ${note})
    ON CONFLICT (email) DO UPDATE SET note = ${note}
  `
}

export async function removeTrustedRenter(email: string): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`DELETE FROM trusted_renters WHERE email = ${email.trim().toLowerCase()}`
}

/* ── Files ── */

export interface RentalFileMeta {
  id: string
  rentalId: string
  kind: string
  filename: string
  contentType: string
  sizeBytes: number
  createdAt: string
}

export interface RentalFile extends RentalFileMeta {
  data: Buffer
}

interface RentalFileRow {
  id: string
  rental_id: string
  kind: string
  filename: string
  content_type: string
  size_bytes: number
  created_at: string | Date
  data?: string
}

function toFileMeta(r: RentalFileRow): RentalFileMeta {
  return {
    id: r.id,
    rentalId: r.rental_id,
    kind: r.kind,
    filename: r.filename,
    contentType: r.content_type,
    sizeBytes: Number(r.size_bytes),
    createdAt: new Date(r.created_at).toISOString(),
  }
}

export interface RentalFileInput {
  rentalId: string
  kind: string
  filename: string
  contentType: string
  data: Buffer
}

export async function insertRentalFile(input: RentalFileInput): Promise<string> {
  await ensureRentalProtectionSchema()
  const id = shortId("file")
  await sql()`
    INSERT INTO rental_files (id, rental_id, kind, filename, content_type, size_bytes, data)
    VALUES (
      ${id}, ${input.rentalId}, ${input.kind}, ${input.filename},
      ${input.contentType}, ${input.data.length}, ${input.data.toString("base64")}
    )
  `
  return id
}

/** Replaces any earlier file of the same kind (e.g. a re-uploaded licence front). */
export async function replaceRentalFile(input: RentalFileInput): Promise<string> {
  await ensureRentalProtectionSchema()
  await sql()`
    DELETE FROM rental_files WHERE rental_id = ${input.rentalId} AND kind = ${input.kind}
  `
  return insertRentalFile(input)
}

export async function listRentalFiles(rentalId: string): Promise<RentalFileMeta[]> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT id, rental_id, kind, filename, content_type, size_bytes, created_at
    FROM rental_files WHERE rental_id = ${rentalId} ORDER BY created_at
  `) as RentalFileRow[]
  return rows.map(toFileMeta)
}

export async function getRentalFile(id: string): Promise<RentalFile | null> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`SELECT * FROM rental_files WHERE id = ${id}`) as RentalFileRow[]
  const r = rows[0]
  return r ? { ...toFileMeta(r), data: Buffer.from(r.data ?? "", "base64") } : null
}

/* ── Handover / return checklists ── */

export interface RentalEvidenceInput {
  rentalId: string
  kind: "pickup" | "return"
  recordedAt: string
  odometer: number | null
  fuel: string
  photoIds: string[]
  signatureFileId: string | null
  signedName: string
  amountOwed: number | null
  notes: string
}

export interface RentalEvidence extends RentalEvidenceInput {
  id: string
  createdAt: string
}

interface RentalEvidenceRow {
  id: string
  rental_id: string
  kind: "pickup" | "return"
  recorded_at: string | Date
  odometer: number | null
  fuel: string | null
  photo_ids: string[]
  signature_file_id: string | null
  signed_name: string | null
  amount_owed: string | number | null
  notes: string | null
  created_at: string | Date
}

function toEvidence(r: RentalEvidenceRow): RentalEvidence {
  return {
    id: r.id,
    rentalId: r.rental_id,
    kind: r.kind,
    recordedAt: new Date(r.recorded_at).toISOString(),
    odometer: r.odometer == null ? null : Number(r.odometer),
    fuel: r.fuel ?? "",
    photoIds: Array.isArray(r.photo_ids) ? r.photo_ids : [],
    signatureFileId: r.signature_file_id,
    signedName: r.signed_name ?? "",
    amountOwed: r.amount_owed == null ? null : Number(r.amount_owed),
    notes: r.notes ?? "",
    createdAt: new Date(r.created_at).toISOString(),
  }
}

/** One pickup and one return record per rental; re-saving overwrites it. */
export async function upsertRentalEvidence(input: RentalEvidenceInput): Promise<RentalEvidence> {
  await ensureRentalProtectionSchema()
  const photos = JSON.stringify(input.photoIds)
  const rows = (await sql()`
    INSERT INTO rental_evidence (
      id, rental_id, kind, recorded_at, odometer, fuel, photo_ids,
      signature_file_id, signed_name, amount_owed, notes
    ) VALUES (
      ${shortId("ev")}, ${input.rentalId}, ${input.kind}, ${input.recordedAt},
      ${input.odometer}, ${input.fuel}, ${photos}::jsonb, ${input.signatureFileId},
      ${input.signedName}, ${input.amountOwed}, ${input.notes}
    )
    ON CONFLICT (rental_id, kind) DO UPDATE SET
      recorded_at = EXCLUDED.recorded_at, odometer = EXCLUDED.odometer,
      fuel = EXCLUDED.fuel, photo_ids = EXCLUDED.photo_ids,
      signature_file_id = EXCLUDED.signature_file_id,
      signed_name = EXCLUDED.signed_name, amount_owed = EXCLUDED.amount_owed,
      notes = EXCLUDED.notes
    RETURNING *
  `) as RentalEvidenceRow[]
  return toEvidence(rows[0])
}

export async function getRentalEvidence(rentalId: string): Promise<RentalEvidence[]> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_evidence WHERE rental_id = ${rentalId} ORDER BY recorded_at
  `) as RentalEvidenceRow[]
  return rows.map(toEvidence)
}

/* ── Email log (what the customer was told, and when) ── */

export interface RentalEmailLogEntry {
  kind: string
  recipient: string
  subject: string
  sentAt: string
}

export async function logRentalEmail(
  rentalId: string,
  kind: string,
  recipient: string,
  subject: string,
): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    INSERT INTO rental_email_log (id, rental_id, kind, recipient, subject)
    VALUES (${shortId("mail")}, ${rentalId}, ${kind}, ${recipient}, ${subject})
  `
}

export async function getRentalEmailLog(rentalId: string): Promise<RentalEmailLogEntry[]> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_email_log WHERE rental_id = ${rentalId} ORDER BY sent_at
  `) as { kind: string; recipient: string; subject: string; sent_at: string | Date }[]
  return rows.map((r) => ({
    kind: r.kind,
    recipient: r.recipient,
    subject: r.subject,
    sentAt: new Date(r.sent_at).toISOString(),
  }))
}

/** The signed lease (Agreements tab) for this renter + vehicle, if one exists. */
export async function findSignedLease(email: string, rego: string): Promise<LeaseAgreement | null> {
  await ensureLeaseSchema()
  const rows = (await sql()`
    SELECT * FROM lease_agreements
    WHERE lower(renter_email) = ${email.trim().toLowerCase()}
      AND upper(rego) = ${rego.trim().toUpperCase()}
      AND status = 'signed'
    ORDER BY signed_at DESC LIMIT 1
  `) as LeaseAgreementRow[]
  return rows[0] ? toLeaseAgreement(rows[0]) : null
}

/* ── Disputes ── */

export interface Dispute {
  id: string
  rentalId: string | null
  /** Set when the disputed charge was an Insurance Access Fee (accident claim). */
  claimId: string | null
  chargeId: string | null
  customerName: string
  amount: number
  currency: string
  reason: string
  status: string
  dueBy: string | null
  evidenceStatus: "none" | "draft" | "submitted"
  evidencePackFileId: string | null
  evidenceSummary: unknown
  evidenceBuiltAt: string | null
  evidenceSubmittedAt: string | null
  createdAt: string
}

interface DisputeRow {
  id: string
  rental_id: string | null
  claim_id?: string | null
  charge_id: string | null
  customer_name: string | null
  amount: string | number
  currency: string
  reason: string | null
  status: string
  due_by: string | Date | null
  evidence_status: Dispute["evidenceStatus"]
  evidence_pack_file_id: string | null
  evidence_summary: unknown
  evidence_built_at: string | Date | null
  evidence_submitted_at: string | Date | null
  created_at: string | Date
}

const iso = (v: string | Date | null) => (v ? new Date(v).toISOString() : null)

function toDispute(r: DisputeRow): Dispute {
  return {
    id: r.id,
    rentalId: r.rental_id,
    claimId: r.claim_id ?? null,
    chargeId: r.charge_id,
    customerName: r.customer_name ?? "",
    amount: Number(r.amount),
    currency: r.currency,
    reason: r.reason ?? "",
    status: r.status,
    dueBy: iso(r.due_by),
    evidenceStatus: r.evidence_status,
    evidencePackFileId: r.evidence_pack_file_id,
    evidenceSummary: r.evidence_summary,
    evidenceBuiltAt: iso(r.evidence_built_at),
    evidenceSubmittedAt: iso(r.evidence_submitted_at),
    createdAt: iso(r.created_at) ?? "",
  }
}

/** Insert on dispute.created; later events only refresh the Stripe-owned fields. */
export async function upsertDispute(d: {
  id: string
  rentalId: string | null
  claimId?: string | null
  chargeId: string | null
  customerName: string
  amount: number
  currency: string
  reason: string
  status: string
  dueBy: string | null
}): Promise<{ created: boolean }> {
  await ensureRentalProtectionSchema()
  await ensureAccidentClaimsSchema()
  // xmax = 0 only on a freshly inserted row — lets the webhook email the owner
  // once even though Stripe may deliver dispute.created more than once.
  const rows = (await sql()`
    INSERT INTO disputes (
      id, rental_id, claim_id, charge_id, customer_name, amount, currency, reason, status, due_by
    ) VALUES (
      ${d.id}, ${d.rentalId}, ${d.claimId ?? null}, ${d.chargeId}, ${d.customerName}, ${d.amount},
      ${d.currency}, ${d.reason}, ${d.status}, ${d.dueBy}
    )
    ON CONFLICT (id) DO UPDATE SET
      claim_id = COALESCE(disputes.claim_id, EXCLUDED.claim_id),
      amount = EXCLUDED.amount, reason = EXCLUDED.reason,
      status = EXCLUDED.status, due_by = EXCLUDED.due_by, updated_at = now()
    RETURNING (xmax = 0) AS created
  `) as { created: boolean }[]
  return { created: Boolean(rows[0]?.created) }
}

const CLOSED_DISPUTE_STATUSES = ["won", "lost", "warning_closed", "prevented"]

export async function getDisputes(includeClosed = false): Promise<Dispute[]> {
  await ensureRentalProtectionSchema()
  const rows = (includeClosed
    ? await sql()`SELECT * FROM disputes ORDER BY due_by ASC NULLS LAST`
    : await sql()`
        SELECT * FROM disputes WHERE NOT (status = ANY(${CLOSED_DISPUTE_STATUSES}))
        ORDER BY due_by ASC NULLS LAST
      `) as DisputeRow[]
  return rows.map(toDispute)
}

export async function getDispute(id: string): Promise<Dispute | null> {
  await ensureRentalProtectionSchema()
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`SELECT * FROM disputes WHERE id = ${id}`) as DisputeRow[]
  return rows[0] ? toDispute(rows[0]) : null
}

export async function markDisputeEvidenceDraft(
  id: string,
  packFileId: string,
  summary: unknown,
): Promise<void> {
  await sql()`
    UPDATE disputes SET evidence_status = 'draft', evidence_pack_file_id = ${packFileId},
      evidence_summary = ${JSON.stringify(summary)}::jsonb,
      evidence_built_at = now(), updated_at = now()
    WHERE id = ${id}
  `
}

export async function markDisputeEvidenceSubmitted(id: string, status: string): Promise<void> {
  await sql()`
    UPDATE disputes SET evidence_status = 'submitted', status = ${status},
      evidence_submitted_at = now(), updated_at = now()
    WHERE id = ${id}
  `
}

/* ───────────────────── Accident claims / Insurance Access Fee ───────────────────── */
//
// An admin reports an accident against a rental; the excess is charged to the
// renter's saved card only after an admin explicitly approves it, and only
// once (the status transition below is atomic, and the Stripe call carries a
// per-claim idempotency key). Photos are rental_files (kind accident_photo).

let accidentSchema: Promise<void> | null = null

export function ensureAccidentClaimsSchema(): Promise<void> {
  accidentSchema ??= (async () => {
    const db = sql()
    await ensureRentalProtectionSchema()
    await db`
      CREATE TABLE IF NOT EXISTS accident_claims (
        id                   TEXT PRIMARY KEY,
        rental_id            TEXT NOT NULL,
        occurred_at          TIMESTAMPTZ NOT NULL,
        location             TEXT NOT NULL DEFAULT '',
        description          TEXT NOT NULL DEFAULT '',
        at_fault             TEXT NOT NULL DEFAULT 'unknown',
        third_party_details  TEXT NOT NULL DEFAULT '',
        insurer_claim_number TEXT NOT NULL DEFAULT '',
        photo_ids            JSONB NOT NULL DEFAULT '[]'::jsonb,
        status               TEXT NOT NULL DEFAULT 'reported',
        excess_amount        NUMERIC NOT NULL,
        charge_amount        NUMERIC,
        card_brand           TEXT,
        card_last4           TEXT,
        payment_intent_id    TEXT,
        payment_link_id      TEXT,
        payment_link_url     TEXT,
        failure_reason       TEXT,
        waive_note           TEXT,
        notice_subject       TEXT,
        notice_text          TEXT,
        notice_sent_at       TIMESTAMPTZ,
        approved_at          TIMESTAMPTZ,
        charged_at           TIMESTAMPTZ,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `
    await db`CREATE INDEX IF NOT EXISTS accident_claims_rental_idx ON accident_claims (rental_id)`
    await db`ALTER TABLE disputes ADD COLUMN IF NOT EXISTS claim_id TEXT`
  })().catch((e) => {
    accidentSchema = null
    throw e
  })
  return accidentSchema
}

export interface AccidentClaimInput {
  rentalId: string
  occurredAt: string
  location: string
  description: string
  atFault: AtFault
  thirdPartyDetails: string
  insurerClaimNumber: string
  photoIds: string[]
}

export interface AccidentClaim extends AccidentClaimInput {
  id: string
  status: ClaimStatus
  /** The most that may be charged: the excess the renter consented to. */
  excessAmount: number
  chargeAmount: number | null
  cardBrand: string | null
  cardLast4: string | null
  paymentIntentId: string | null
  paymentLinkId: string | null
  paymentLinkUrl: string | null
  failureReason: string | null
  waiveNote: string | null
  noticeSubject: string | null
  noticeText: string | null
  noticeSentAt: string | null
  approvedAt: string | null
  chargedAt: string | null
  createdAt: string
  updatedAt: string
}

interface AccidentClaimRow {
  id: string
  rental_id: string
  occurred_at: string | Date
  location: string
  description: string
  at_fault: AtFault
  third_party_details: string
  insurer_claim_number: string
  photo_ids: unknown
  status: ClaimStatus
  excess_amount: string | number
  charge_amount: string | number | null
  card_brand: string | null
  card_last4: string | null
  payment_intent_id: string | null
  payment_link_id: string | null
  payment_link_url: string | null
  failure_reason: string | null
  waive_note: string | null
  notice_subject: string | null
  notice_text: string | null
  notice_sent_at: string | Date | null
  approved_at: string | Date | null
  charged_at: string | Date | null
  created_at: string | Date
  updated_at: string | Date
}

function toClaim(r: AccidentClaimRow): AccidentClaim {
  return {
    id: r.id,
    rentalId: r.rental_id,
    occurredAt: new Date(r.occurred_at).toISOString(),
    location: r.location,
    description: r.description,
    atFault: r.at_fault,
    thirdPartyDetails: r.third_party_details,
    insurerClaimNumber: r.insurer_claim_number,
    photoIds: Array.isArray(r.photo_ids) ? r.photo_ids.map(String) : [],
    status: r.status,
    excessAmount: Number(r.excess_amount),
    chargeAmount: r.charge_amount == null ? null : Number(r.charge_amount),
    cardBrand: r.card_brand,
    cardLast4: r.card_last4,
    paymentIntentId: r.payment_intent_id,
    paymentLinkId: r.payment_link_id,
    paymentLinkUrl: r.payment_link_url,
    failureReason: r.failure_reason,
    waiveNote: r.waive_note,
    noticeSubject: r.notice_subject,
    noticeText: r.notice_text,
    noticeSentAt: iso(r.notice_sent_at),
    approvedAt: iso(r.approved_at),
    chargedAt: iso(r.charged_at),
    createdAt: iso(r.created_at) ?? "",
    updatedAt: iso(r.updated_at) ?? "",
  }
}

export async function createAccidentClaim(
  input: AccidentClaimInput & { excessAmount: number },
): Promise<AccidentClaim> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    INSERT INTO accident_claims (
      id, rental_id, occurred_at, location, description, at_fault,
      third_party_details, insurer_claim_number, photo_ids, excess_amount
    ) VALUES (
      ${shortId("claim")}, ${input.rentalId}, ${input.occurredAt}, ${input.location},
      ${input.description}, ${input.atFault}, ${input.thirdPartyDetails},
      ${input.insurerClaimNumber}, ${JSON.stringify(input.photoIds)}::jsonb,
      ${input.excessAmount}
    )
    RETURNING *
  `) as AccidentClaimRow[]
  return toClaim(rows[0])
}

export async function getAccidentClaims(rentalId?: string): Promise<AccidentClaim[]> {
  await ensureAccidentClaimsSchema()
  const rows = (rentalId
    ? await sql()`SELECT * FROM accident_claims WHERE rental_id = ${rentalId} ORDER BY created_at DESC`
    : await sql()`SELECT * FROM accident_claims ORDER BY created_at DESC`) as AccidentClaimRow[]
  return rows.map(toClaim)
}

export async function getAccidentClaim(id: string): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`SELECT * FROM accident_claims WHERE id = ${id}`) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

/** Rental ids with a claim that could still be charged — their card must stay on file. */
export async function hasOpenAccidentClaim(rentalId: string): Promise<boolean> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    SELECT 1 FROM accident_claims
    WHERE rental_id = ${rentalId} AND status = ANY(${OPEN_CLAIM_STATUSES})
    LIMIT 1
  `) as unknown[]
  return rows.length > 0
}

/** Edits the report while it is still being assessed (before any charge). */
export async function updateAccidentClaimDetails(
  id: string,
  input: Omit<AccidentClaimInput, "rentalId">,
): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    UPDATE accident_claims SET
      occurred_at = ${input.occurredAt}, location = ${input.location},
      description = ${input.description}, at_fault = ${input.atFault},
      third_party_details = ${input.thirdPartyDetails},
      insurer_claim_number = ${input.insurerClaimNumber},
      photo_ids = ${JSON.stringify(input.photoIds)}::jsonb, updated_at = now()
    WHERE id = ${id} AND status IN ('reported', 'under_review')
    RETURNING *
  `) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

export async function markClaimUnderReview(id: string): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    UPDATE accident_claims SET status = 'under_review', updated_at = now()
    WHERE id = ${id} AND status = 'reported'
    RETURNING *
  `) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

/**
 * The single gate in front of the Stripe charge: only one request can move a
 * claim from reported / under_review to charge_approved, so a double click or
 * two admins at once can never start two charges.
 */
export async function approveClaimCharge(
  id: string,
  a: { amount: number; cardBrand: string | null; cardLast4: string | null },
): Promise<{ claim: AccidentClaim; previousStatus: ClaimStatus } | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    WITH prev AS (
      SELECT status FROM accident_claims
      WHERE id = ${id} AND status IN ('reported', 'under_review')
      FOR UPDATE
    )
    UPDATE accident_claims c SET
      status = 'charge_approved', charge_amount = ${a.amount},
      card_brand = ${a.cardBrand}, card_last4 = ${a.cardLast4},
      approved_at = now(), updated_at = now()
    FROM prev
    WHERE c.id = ${id}
    RETURNING c.*, prev.status AS previous_status
  `) as (AccidentClaimRow & { previous_status: ClaimStatus })[]
  return rows[0] ? { claim: toClaim(rows[0]), previousStatus: rows[0].previous_status } : null
}

/** Undo an approval when the notice email could not be sent (nothing charged). */
export async function revertClaimApproval(id: string, status: ClaimStatus): Promise<void> {
  await sql()`
    UPDATE accident_claims
    SET status = ${status}, charge_amount = NULL, approved_at = NULL, updated_at = now()
    WHERE id = ${id} AND status = 'charge_approved' AND payment_intent_id IS NULL
  `
}

export async function recordClaimNotice(id: string, subject: string, text: string): Promise<void> {
  await sql()`
    UPDATE accident_claims
    SET notice_subject = ${subject}, notice_text = ${text}, notice_sent_at = now(), updated_at = now()
    WHERE id = ${id}
  `
}

export async function setClaimPaymentIntent(id: string, paymentIntentId: string): Promise<void> {
  await sql()`
    UPDATE accident_claims SET payment_intent_id = ${paymentIntentId}, updated_at = now()
    WHERE id = ${id} AND status <> 'charged'
  `
}

/** Money received — from the off-session charge or the fallback payment link. */
export async function markClaimCharged(
  id: string,
  paymentIntentId: string,
  amount: number,
): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    UPDATE accident_claims SET
      status = 'charged', payment_intent_id = ${paymentIntentId},
      charge_amount = ${amount}, failure_reason = NULL,
      charged_at = now(), updated_at = now()
    WHERE id = ${id} AND status <> 'charged'
    RETURNING *
  `) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

export async function markClaimChargeFailed(
  id: string,
  f: { paymentIntentId: string | null; reason: string },
): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    UPDATE accident_claims SET
      status = 'charge_failed', failure_reason = ${f.reason},
      payment_intent_id = COALESCE(${f.paymentIntentId}, payment_intent_id),
      updated_at = now()
    WHERE id = ${id} AND status = 'charge_approved'
    RETURNING *
  `) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

export async function setClaimPaymentLink(id: string, linkId: string, url: string): Promise<void> {
  await sql()`
    UPDATE accident_claims SET payment_link_id = ${linkId}, payment_link_url = ${url}, updated_at = now()
    WHERE id = ${id}
  `
}

export async function waiveClaim(id: string, note: string): Promise<AccidentClaim | null> {
  await ensureAccidentClaimsSchema()
  const rows = (await sql()`
    UPDATE accident_claims SET status = 'waived', waive_note = ${note}, updated_at = now()
    WHERE id = ${id} AND status IN ('reported', 'under_review', 'charge_failed')
    RETURNING *
  `) as AccidentClaimRow[]
  return rows[0] ? toClaim(rows[0]) : null
}

/**
 * The card / BECS checkout rental for the same renter + car, if any — its
 * Stripe Customer is reused for the lease's card on file, so one renter does
 * not end up with two customers.
 */
export async function findStripeRentalFor(
  email: string,
  rego: string,
): Promise<RentalAgreement | null> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT * FROM rental_agreements
    WHERE lower(customer_email) = ${email.trim().toLowerCase()}
      AND upper(vehicle_rego) = ${rego.trim().toUpperCase()}
      AND COALESCE(stripe_customer_id, '') <> ''
      AND id NOT LIKE 'lease-%'
      AND status IN ('active', 'pending_payment')
    ORDER BY start_date DESC LIMIT 1
  `) as RentalAgreementRow[]
  return rows[0] ? toRentalAgreement(rows[0]) : null
}

/** Card details on a rental row created from a signed lease. */
export async function setRentalCard(
  id: string,
  c: { customerId: string; paymentMethodId: string; brand: string | null; last4: string | null },
): Promise<void> {
  await ensureRentalProtectionSchema()
  await sql()`
    UPDATE rental_agreements SET
      stripe_customer_id = ${c.customerId}, stripe_payment_method_id = ${c.paymentMethodId},
      card_brand = ${c.brand}, card_last4 = ${c.last4}
    WHERE id = ${id}
  `
}

/* ───────────────────── Weekly AI agents ───────────────────── */
//
// The agents (src/lib/agents) only ever READ business data. The one table they
// write is agent_reports, their own output.

/** Create agent_reports if absent. Re-running a week overwrites its row. */
export async function createAgentReportsTable(): Promise<void> {
  await sql()`
    CREATE TABLE IF NOT EXISTS agent_reports (
      id           TEXT PRIMARY KEY,
      agent_id     TEXT NOT NULL,
      week_start   DATE NOT NULL,
      facts        JSONB NOT NULL DEFAULT '{}'::jsonb,
      report       TEXT NOT NULL DEFAULT '',
      status       TEXT NOT NULL DEFAULT 'ok',
      generated_by TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (agent_id, week_start)
    )
  `
}

let agentReportsReady: Promise<void> | null = null

export function ensureAgentReportsTable(): Promise<void> {
  agentReportsReady ??= createAgentReportsTable().catch((e) => {
    agentReportsReady = null
    throw e
  })
  return agentReportsReady
}

export interface AgentReportRow {
  agentId: string
  weekStart: string
  facts: unknown
  report: string
  status: "ok" | "error"
  generatedBy: string | null
  createdAt: string
}

export async function upsertAgentReport(r: {
  agentId: string
  weekStart: string
  facts: unknown
  report: string
  status: "ok" | "error"
  generatedBy: string
}): Promise<void> {
  await ensureAgentReportsTable()
  const facts = JSON.stringify(r.facts ?? {})
  await sql()`
    INSERT INTO agent_reports (id, agent_id, week_start, facts, report, status, generated_by)
    VALUES (
      ${`${r.agentId}:${r.weekStart}`}, ${r.agentId}, ${r.weekStart}::date,
      ${facts}::jsonb, ${r.report}, ${r.status}, ${r.generatedBy}
    )
    ON CONFLICT (agent_id, week_start) DO UPDATE SET
      facts = EXCLUDED.facts, report = EXCLUDED.report, status = EXCLUDED.status,
      generated_by = EXCLUDED.generated_by, created_at = now()
  `
}

/** Weeks that have at least one report, newest first ("YYYY-MM-DD"). */
export async function getAgentReportWeeks(): Promise<string[]> {
  await ensureAgentReportsTable()
  const rows = (await sql()`
    SELECT DISTINCT to_char(week_start, 'YYYY-MM-DD') AS w
    FROM agent_reports ORDER BY w DESC LIMIT 104
  `) as { w: string }[]
  return rows.map((r) => r.w)
}

export async function getAgentReports(weekStart: string): Promise<AgentReportRow[]> {
  await ensureAgentReportsTable()
  const rows = (await sql()`
    SELECT agent_id, to_char(week_start, 'YYYY-MM-DD') AS week_start, facts,
           report, status, generated_by, created_at
    FROM agent_reports WHERE week_start = ${weekStart}::date ORDER BY agent_id
  `) as {
    agent_id: string
    week_start: string
    facts: unknown
    report: string
    status: string
    generated_by: string | null
    created_at: string | Date
  }[]
  return rows.map((r) => ({
    agentId: r.agent_id,
    weekStart: r.week_start,
    facts: r.facts,
    report: r.report,
    status: r.status === "error" ? "error" : "ok",
    generatedBy: r.generated_by,
    createdAt: new Date(r.created_at).toISOString(),
  }))
}

/** Fleet agent: every car without photo data, plus compliance dates. */
export interface FleetAgentVehicle {
  id: string
  name: string
  rego: string
  status: RentalVehicle["status"]
  weeklyRate: number
  statusChangedAt: string | null
  regoExpiry: string
  ctpExpiry: string
  insuranceExpiry: string
  nextServiceDate: string
}

export async function getFleetForAgent(): Promise<FleetAgentVehicle[]> {
  await ensureVehicleCompliance()
  const rows = (await sql()`
    SELECT id, name, rego, status, available, weekly_rate, status_changed_at,
           rego_expiry, ctp_expiry, insurance_expiry, next_service_date
    FROM vehicles ORDER BY sort_order ASC, created_at ASC
  `) as {
    id: string
    name: string
    rego: string | null
    status: string | null
    available: boolean
    weekly_rate: string | number
    status_changed_at: string | Date | null
    rego_expiry: string | Date | null
    ctp_expiry: string | Date | null
    insurance_expiry: string | Date | null
    next_service_date: string | Date | null
  }[]
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rego: r.rego ?? "",
    status: r.status ? parseVehicleStatus(r.status) : r.available ? "available" : "hidden",
    weeklyRate: Number(r.weekly_rate),
    statusChangedAt: iso(r.status_changed_at),
    regoExpiry: dateOnly(r.rego_expiry),
    ctpExpiry: dateOnly(r.ctp_expiry),
    insuranceExpiry: dateOnly(r.insurance_expiry),
    nextServiceDate: dateOnly(r.next_service_date),
  }))
}

/**
 * Legacy rent records from one-off card payments (active_rentals). Their
 * next_due_date is set once, a week after the payment, and never moves.
 */
export async function getLegacyRentRecords(): Promise<ActiveRental[]> {
  try {
    const rows = (await sql()`
      SELECT * FROM active_rentals WHERE status = 'active'
    `) as ActiveRentalRow[]
    return rows.map(toActiveRental)
  } catch (e) {
    if (/does not exist/.test((e as Error)?.message ?? "")) return []
    throw e
  }
}

/** Amounts recorded as still owing on a return checklist. */
export async function getReturnAmountsOwed(): Promise<
  { rentalId: string; customerName: string; vehicleRego: string; amountOwed: number; recordedAt: string }[]
> {
  await ensureRentalProtectionSchema()
  const rows = (await sql()`
    SELECT e.rental_id, e.amount_owed, e.recorded_at, r.customer_name, r.vehicle_rego
    FROM rental_evidence e
    LEFT JOIN rental_agreements r ON r.id = e.rental_id
    WHERE e.kind = 'return' AND e.amount_owed > 0
    ORDER BY e.recorded_at DESC
  `) as {
    rental_id: string
    amount_owed: string | number
    recorded_at: string | Date
    customer_name: string | null
    vehicle_rego: string | null
  }[]
  return rows.map((r) => ({
    rentalId: r.rental_id,
    customerName: r.customer_name ?? "Unknown",
    vehicleRego: r.vehicle_rego ?? "",
    amountOwed: Number(r.amount_owed),
    recordedAt: new Date(r.recorded_at).toISOString(),
  }))
}
