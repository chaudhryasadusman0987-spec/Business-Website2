/**
 * One-off: set studio photos as the main photo of the five cars added in the
 * December 2026 fleet sync (see update-fleet-dec2026.ts).
 *
 *   npx tsx --env-file=.env.local scripts/add-fleet-photos-dec2026.ts "<photo folder>"           # dry run
 *   npx tsx --env-file=.env.local scripts/add-fleet-photos-dec2026.ts "<photo folder>" --apply   # write
 *
 * Photos are encoded the way the dashboard's ImageInput does it (longest side
 * 1000 px, JPEG quality 82, stored inline as a data URL), so the dashboard can
 * edit them afterwards like any upload. A car's previous main photo is moved
 * to the front of its gallery, not dropped. Safe to re-run: a car whose main
 * photo already is the new one is skipped.
 */
import { join } from "node:path"
import sharp from "sharp"
import { neon } from "@neondatabase/serverless"

const PHOTOS: Record<string, string> = {
  "070LM3": "Silver Toyota Sedan in Studio Lighting.png", // 2015 Camry (XV50)
  "343DK2": "Silver Toyota Camry Studio Profile.png", // 2010 Camry (XV40)
  "346WSI": "Silver Toyota Prius in Studio Lighting.png", // 2013 Prius (3rd gen)
  "874RW2": "Glossy Black Toyota Prius Studio Portrait.png", // 2008 Prius (2nd gen)
  "161RH9": "Silver Toyota Prius Studio Showcase.png", // 2005 Prius (2nd gen)
}

async function toDataUrl(file: string): Promise<string> {
  const buf = await sharp(file)
    .rotate()
    .resize(1000, 1000, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer()
  return `data:image/jpeg;base64,${buf.toString("base64")}`
}

async function main() {
  const dir = process.argv[2]
  const apply = process.argv.includes("--apply")
  if (!dir || dir.startsWith("--")) throw new Error("Pass the photo folder as the first argument")
  const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL
  if (!url) throw new Error("DATABASE_URL is not set (run with --env-file=.env.local)")
  const sql = neon(url, { fetchOptions: { cache: "no-store" } })

  for (const rego of Object.keys(PHOTOS)) {
    const file = join(dir, PHOTOS[rego])
    const photo = await toDataUrl(file)
    const rows = (await sql`
      SELECT id, image, images FROM vehicles WHERE upper(rego) = ${rego}
    `) as { id: string; image: string | null; images: unknown }[]
    const car = rows[0]
    if (!car) {
      console.log(`MISSING ${rego}: no such car, skipped`)
      continue
    }
    if (car.image === photo) {
      console.log(`OK ${rego}: already has this photo`)
      continue
    }
    const gallery = Array.isArray(car.images) ? car.images.map(String) : []
    if (car.image && !gallery.includes(car.image)) gallery.unshift(car.image)
    const kb = Math.round(photo.length / 1024)
    console.log(
      `${apply ? "SET" : "WOULD SET"} ${rego}: ${PHOTOS[rego]} (${kb} KB)` +
        (car.image ? ", old main photo moved to gallery #1" : "") +
        ` — gallery now ${gallery.length}`,
    )
    if (apply) {
      await sql`
        UPDATE vehicles
        SET image = ${photo}, images = ${JSON.stringify(gallery)}::jsonb
        WHERE id = ${car.id}
      `
    }
  }
  if (!apply) console.log("\nDry run — nothing written (pass --apply)")
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
