/**
 * One-off: bring the `vehicles` table in line with the December 2026 fleet list.
 *
 *   npx tsx --env-file=.env.local scripts/update-fleet-dec2026.ts           # dry run
 *   npx tsx --env-file=.env.local scripts/update-fleet-dec2026.ts --apply   # write
 *
 * Safe to re-run: every car is matched by rego (case-insensitive, the same key
 * as the vehicles_rego_unique index) and updated in place, or inserted once.
 *
 * - Updates only the listing details (name, year, make, model, body, fuel,
 *   seats, weekly rate, status, display order). Photos, bond, variant, engine,
 *   transmission and colours set in the dashboard are left alone.
 * - Cars not on the list are set to hidden, never deleted (rental history).
 * - A car with an active rental keeps its current status whatever the list says.
 *
 * DATABASE_URL in .env.local is the LIVE database. Dry run first.
 */
import { neon } from "@neondatabase/serverless"

type Status = "available" | "coming_soon" | "hidden"

interface Car {
  year: number
  make: string
  model: string
  body: string
  fuel: string
  seats: number
  rate: number
  status: Status
  rego: string
}

const c = (
  year: number, make: string, model: string, body: string, fuel: string,
  seats: number, rate: number, status: Status, rego: string,
): Car => ({ year, make, model, body, fuel, seats, rate, status, rego })

// The list order is the display order (sort_order 10, 20, 30 …).
const FLEET: Car[] = [
  c(2016, "Toyota", "Camry", "Sedan", "Petrol", 5, 250, "available", "450PO8"),
  c(2015, "Toyota", "Camry", "Sedan", "Petrol", 5, 250, "available", "070LM3"),
  c(2015, "Toyota", "Camry", "Sedan", "Petrol", 5, 250, "hidden", "046QH5"), // reported stolen
  c(2013, "Toyota", "Camry", "Sedan", "Petrol", 5, 220, "available", "997QG5"),
  c(2012, "Toyota", "Camry", "Sedan", "Petrol", 5, 220, "available", "847AA2"),
  c(2011, "Toyota", "Camry", "Sedan", "Petrol", 5, 220, "available", "574RV7"),
  c(2010, "Toyota", "Camry", "Sedan", "Petrol", 5, 220, "available", "343DK2"),
  c(2007, "Toyota", "Corolla", "Sedan", "Petrol", 5, 180, "available", "679RK3"),
  c(2017, "Toyota", "HiLux", "Ute", "Petrol", 5, 300, "available", "816QU8"),
  c(2013, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "available", "346WSI"),
  c(2008, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "available", "874RW2"),
  c(2007, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "available", "976QP2"),
  c(2006, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "coming_soon", "805QH2"), // rego renewal pending
  c(2005, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "available", "161RH9"),
  c(2004, "Toyota", "Prius", "Hatchback", "Hybrid", 5, 200, "available", "093OR8"),
  c(2008, "Toyota", "Yaris", "Hatchback", "Petrol", 5, 180, "available", "896RC3"),
  c(2007, "Toyota", "Yaris", "Hatchback", "Petrol", 5, 180, "available", "626NN6"),
  c(2007, "Toyota", "Yaris", "Hatchback", "Petrol", 5, 180, "available", "483EH5"),
  c(2016, "Ford", "Kuga", "SUV", "Petrol", 5, 250, "available", "260QK8"),
  c(2007, "Honda", "Civic", "Sedan", "Petrol", 5, 180, "available", "017RP3"),
  c(2008, "Honda", "Jazz", "Hatchback", "Petrol", 5, 180, "available", "018RP3"),
  c(2007, "Honda", "Jazz", "Hatchback", "Petrol", 5, 180, "available", "004QR8"),
  c(2015, "Mitsubishi", "Mirage", "Hatchback", "Petrol", 5, 180, "available", "167RI5"),
]

const APPLY = process.argv.includes("--apply")

interface Row {
  id: string
  name: string
  year: number
  make: string | null
  model: string | null
  type: string | null
  fuel_type: string | null
  seats: number | null
  rego: string | null
  weekly_rate: string
  bond: string
  status: string | null
  available: boolean
  sort_order: number
  has_photo: boolean
  image_alt: string | null
}

const norm = (r: string | null | undefined) => (r ?? "").trim().toUpperCase()
const fleetName = (v: Car) => `${v.year} ${v.make} ${v.model}`

async function main() {
  const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL
  if (!url) throw new Error("DATABASE_URL is not set (run with --env-file=.env.local)")
  const sql = neon(url, { fetchOptions: { cache: "no-store" } })

  const read = async () =>
    (await sql`
      SELECT id, name, year, make, model, type, fuel_type, seats, rego,
             weekly_rate, bond, status, available, sort_order, image_alt,
             (coalesce(image, '') <> '') AS has_photo
      FROM vehicles ORDER BY sort_order ASC, created_at ASC
    `) as Row[]

  // A car is "rented" while it has an active agreement or active rent reminder.
  const rentedIds = async () => {
    const ids = new Set<string>()
    for (const q of [
      sql`SELECT DISTINCT vehicle_id FROM rental_agreements WHERE status = 'active'`,
      sql`SELECT DISTINCT vehicle_id FROM active_rentals WHERE status = 'active'`,
    ]) {
      try {
        for (const r of (await q) as { vehicle_id: string }[]) ids.add(r.vehicle_id)
      } catch {
        /* table not created yet: nothing rented through it */
      }
    }
    return ids
  }

  const before = await read()
  const rented = await rentedIds()
  printTable("BEFORE", before, rented)

  const byRego = new Map<string, Row>()
  for (const r of before) if (norm(r.rego)) byRego.set(norm(r.rego), r)

  // Default bond for new cars: the most common bond already on the fleet.
  const bondCounts = new Map<number, number>()
  for (const r of before) {
    const b = Number(r.bond)
    if (b > 0) bondCounts.set(b, (bondCounts.get(b) ?? 0) + 1)
  }
  const defaultBond = Array.from(bondCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0

  const actions: string[] = []
  const listed = new Set(FLEET.map((v) => norm(v.rego)))

  for (let i = 0; i < FLEET.length; i++) {
    const v = FLEET[i]
    const rego = norm(v.rego)
    const sortOrder = (i + 1) * 10
    const existing = byRego.get(rego)
    const alt = `${fleetName(v)} ${v.body}`
    if (existing) {
      const isRented = rented.has(existing.id)
      const status = isRented ? (existing.status ?? "available") : v.status
      if (isRented && status !== v.status) {
        actions.push(`KEEP STATUS ${rego}: active rental, left as "${status}" (list says "${v.status}")`)
      }
      actions.push(`UPDATE ${rego} → ${fleetName(v)}, $${v.rate}/wk, ${status}`)
      if (APPLY) {
        await sql`
          UPDATE vehicles SET
            name        = ${fleetName(v)},
            year        = ${v.year},
            make        = ${v.make},
            model       = ${v.model},
            type        = ${v.body},
            fuel_type   = ${v.fuel},
            seats       = ${v.seats},
            weekly_rate = ${v.rate},
            status      = ${status},
            available   = ${status === "available"},
            sort_order  = ${sortOrder},
            image_alt   = coalesce(nullif(image_alt, ''), ${alt})
          WHERE id = ${existing.id}
        `
      }
    } else {
      const id = `veh-${rego.toLowerCase()}`
      actions.push(`INSERT ${rego} → ${fleetName(v)}, $${v.rate}/wk, ${v.status} (id ${id}, bond $${defaultBond}, no photo)`)
      if (APPLY) {
        await sql`
          INSERT INTO vehicles
            (id, name, year, make, model, type, rego, image, images, image_alt,
             weekly_rate, bond, available, status, sort_order, fuel_type, seats)
          VALUES (
            ${id}, ${fleetName(v)}, ${v.year}, ${v.make}, ${v.model}, ${v.body},
            ${rego}, NULL, '[]'::jsonb, ${alt},
            ${v.rate}, ${defaultBond}, ${v.status === "available"}, ${v.status},
            ${sortOrder}, ${v.fuel}, ${v.seats}
          )
          ON CONFLICT (id) DO NOTHING
        `
      }
    }
  }

  // Everything not on the list (Pulsar 735ZQW, Swift 290QT9, Getz 343QF8, and
  // anything else) is hidden — never deleted, it may have rental history.
  for (const r of before) {
    if (listed.has(norm(r.rego))) continue
    const label = `${norm(r.rego) || "(no rego)"} ${r.name}`
    if (rented.has(r.id)) {
      actions.push(`SKIP ${label}: not on list but has an active rental — status left as "${r.status}"`)
      continue
    }
    if (r.status === "hidden") {
      actions.push(`OK ${label}: not on list, already hidden`)
      continue
    }
    actions.push(`HIDE ${label}: not on list (was "${r.status}")`)
    if (APPLY) {
      await sql`
        UPDATE vehicles SET status = 'hidden', available = false,
               sort_order = GREATEST(sort_order, 1000)
        WHERE id = ${r.id}
      `
    }
  }
  if (!byRego.has("343QF8")) actions.push("OK 343QF8 Getz: not in the table, nothing to hide")

  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written (pass --apply)"}:`)
  for (const a of actions) console.log("  " + a)

  if (APPLY) {
    const after = await read()
    printTable("AFTER", after, await rentedIds())
    const visible = after.filter((r) => r.status !== "hidden")
    const rentedNow = await rentedIds()
    console.log("\nCOUNTS")
    console.log(`  available (status)          : ${after.filter((r) => r.status === "available").length}`)
    console.log(`  available & not rented      : ${after.filter((r) => r.status === "available" && !rentedNow.has(r.id)).length}`)
    console.log(`  coming soon                 : ${after.filter((r) => r.status === "coming_soon").length}`)
    console.log(`  hidden                      : ${after.filter((r) => r.status === "hidden").length}`)
    console.log(`  shown on public site        : ${visible.length}`)
  }
}

function printTable(title: string, rows: Row[], rented: Set<string>) {
  console.log(`\n${title} (${rows.length} rows)`)
  console.table(
    rows.map((r) => ({
      rego: r.rego ?? "",
      name: r.name,
      body: r.type ?? "",
      fuel: r.fuel_type ?? "",
      seats: r.seats,
      "$/wk": Number(r.weekly_rate),
      bond: Number(r.bond),
      status: r.status,
      rented: rented.has(r.id) ? "YES" : "",
      photo: r.has_photo ? "yes" : "—",
      sort: r.sort_order,
      id: r.id,
    })),
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
