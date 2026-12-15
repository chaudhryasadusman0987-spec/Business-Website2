// Google Places API (New) — server-side only.
// Docs: https://developers.google.com/maps/documentation/places/web-service/text-search
import { COUNTRIES } from './countries';
import type { Lead } from './types';

const SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';

const PLACE_FIELDS = [
  'id',
  'displayName',
  'formattedAddress',
  'nationalPhoneNumber',
  'internationalPhoneNumber',
  'websiteUri',
  'rating',
  'userRatingCount',
  'regularOpeningHours',
  'reviews',
  'googleMapsUri',
  'businessStatus',
  'primaryTypeDisplayName',
];

const SEARCH_FIELD_MASK = PLACE_FIELDS.map((f) => `places.${f}`).join(',') + ',nextPageToken';
// Details for saved leads: no reviews needed (cheaper).
const DETAIL_FIELD_MASK = PLACE_FIELDS.filter((f) => f !== 'reviews').join(',');

/** Big chains and franchises we don't want to pitch. Edit freely. */
export const CHAIN_BLOCKLIST = [
  'ultra tune', 'mycar', 'bob jane', 'midas', 'kmart tyre', 'jax tyres', 'beaurepaires',
  "mcdonald", 'kfc', 'hungry jack', 'subway', 'domino', 'pizza hut', 'guzman', 'grill\'d',
  'oporto', 'red rooster', 'nando', 'boost juice', 'gloria jean', 'starbucks', 'zarraffa',
  'just cuts', 'jim\'s', 'snap fitness', 'anytime fitness', 'f45', 'bupa', 'priceline',
  'chemist warehouse', 'terry white', 'woolworths', 'coles', 'aldi', 'iga', '7-eleven',
  'bunnings', 'officeworks', 'jb hi-fi', 'harvey norman', 'repco', 'supercheap',
];

function apiKey(): string {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new Error('GOOGLE_PLACES_API_KEY is not set');
  return key;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function searchPlaces(textQuery: string, maxResults = 60, regionCode = 'AU'): Promise<any[]> {
  const out: any[] = [];
  let pageToken: string | undefined;

  do {
    const res = await fetch(SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey(),
        'X-Goog-FieldMask': SEARCH_FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery,
        pageSize: 20,
        regionCode,
        languageCode: 'en',
        ...(pageToken ? { pageToken } : {}),
      }),
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Google Places search failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const data = await res.json();
    out.push(...(data.places ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken && out.length < maxResults);

  return out.slice(0, maxResults);
}

export async function getPlace(placeId: string): Promise<any | null> {
  const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
    headers: { 'X-Goog-Api-Key': apiKey(), 'X-Goog-FieldMask': DETAIL_FIELD_MASK },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return res.json();
}

/**
 * "61 Shelley St, Sunnybank QLD 4109, Australia" -> "Sunnybank QLD"
 * "10/35 Station Rd, Logan Central QLD 4114"     -> "Logan Central QLD"
 * "12 Mall Rd, Gulberg III, Lahore, 54000, Pakistan" -> "Lahore"
 * (Google usually leaves the country off when it matches the regionCode.)
 */
export function suburbFromAddress(address: string): string {
  // UAE addresses often use " - " instead of commas.
  const parts = address.split(/,|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  const countryNames = new Set(COUNTRIES.map((c) => c.name.toLowerCase()).concat(['uae', 'usa', 'uk']));
  if (parts.length && countryNames.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  // Australian addresses: the part with the state ("Sunnybank QLD 4109").
  const withState = [...parts].reverse().find((p) => /\b(QLD|NSW|VIC|SA|WA|TAS|NT|ACT)\b/.test(p));
  if (withState) return withState.replace(/\s+\d{4}$/, '');
  // Elsewhere: the last part that isn't just a postcode, with any postcode stripped.
  const last = [...parts].reverse().find((p) => /[a-z]{3,}/i.test(p.replace(/\b\w*\d\w*\b/g, '')));
  return (last ?? parts[parts.length - 1] ?? '').replace(/\s*\b\w*\d\w*\b/g, '').trim();
}

/** "+61 494 421 150" -> "+61494421150", "0494 421 150" -> "0494421150". */
export function normalisePhone(phone: string): string {
  const t = phone.trim();
  return (t.startsWith('+') ? '+' : '') + t.replace(/\D/g, '');
}

/** Australian mobile: the normalised number starts with +614 or 04. */
export function isAustralianMobile(phone: string | null | undefined): boolean {
  if (!phone) return false;
  const n = normalisePhone(phone);
  return n.startsWith('+614') || n.startsWith('04');
}

/**
 * Mobile numbers are the ones that can receive WhatsApp. Australian numbers
 * use isAustralianMobile (international or national format); other countries
 * use their pattern in countries.ts. Returns the international digits, or null.
 */
export function whatsappNumberFrom(
  intlPhone: string | null | undefined,
  nationalPhone?: string | null,
): string | null {
  if (!intlPhone) return null;
  const digits = intlPhone.replace(/\D/g, '');
  if (digits.startsWith('61')) {
    return isAustralianMobile(intlPhone) || isAustralianMobile(nationalPhone) ? digits : null;
  }
  return COUNTRIES.some((c) => c.mobile.test(digits)) ? digits : null;
}

export function isChain(name: string): boolean {
  const n = name.toLowerCase();
  return CHAIN_BLOCKLIST.some((c) => n.includes(c));
}

export function toLead(p: any): Lead {
  const address: string = p.formattedAddress ?? '';
  const reviews: string[] = (p.reviews ?? [])
    .map((r: any) => (r.originalText?.text ?? r.text?.text ?? '').trim())
    .filter(Boolean)
    .slice(0, 5);

  return {
    placeId: p.id,
    name: p.displayName?.text ?? 'Unknown',
    address,
    suburb: suburbFromAddress(address),
    category: p.primaryTypeDisplayName?.text ?? null,
    phone: p.nationalPhoneNumber ?? null,
    intlPhone: p.internationalPhoneNumber ?? null,
    whatsappNumber: whatsappNumberFrom(p.internationalPhoneNumber, p.nationalPhoneNumber),
    mapsUrl: p.googleMapsUri ?? null,
    website: p.websiteUri ?? null,
    websiteStatus: 'none',
    websiteIssues: [],
    rating: typeof p.rating === 'number' ? p.rating : null,
    reviewCount: p.userRatingCount ?? 0,
    hours: p.regularOpeningHours?.weekdayDescriptions ?? [],
    reviews,
    needScore: null,
    painPoints: [],
    services: [],
    pitch: null,
  };
}
