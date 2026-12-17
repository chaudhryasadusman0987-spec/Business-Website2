import { waitUntil } from "@vercel/functions"

/**
 * Runs `work` (emails, mostly) without making the caller wait. On Vercel the
 * function stays alive until it finishes; locally the server simply keeps
 * going. Only for work that may be lost: the response is already sent, so
 * Stripe won't retry it. Anything about money must be awaited instead.
 */
export function runAfter(label: string, work: () => Promise<unknown>): void {
  waitUntil(work().catch((e) => console.error(`${label}:`, e)))
}
