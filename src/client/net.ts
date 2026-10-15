/**
 * In-flight request hygiene for the client half (v0.8.20).
 *
 * Every Host-route fetch registers its AbortController here; the panel
 * cancels the whole set when it unmounts. Without this, a panel closed (or
 * a plugin hot-swap) mid-search left fetches running that would resolve
 * into unmounted components — wasted work at best, a stale error surfaced
 * into persisted store state at worst.
 *
 * Lives in its own module (not the client entry) so both the fetch wrapper
 * and the panel can import it without a cycle: the entry imports the panel.
 */

/** Every request currently on the wire, newest last. */
const inFlight = new Set<AbortController>()

/**
 * Run `fetch` with a controller tracked in the registry. Identical to a
 * bare fetch otherwise — the caller keeps parsing/handling the response.
 */
export async function trackedFetch(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController()
  inFlight.add(controller)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    inFlight.delete(controller)
  }
}

/**
 * Abort every tracked request. Called from the panel's unmount cleanup;
 * a plugin hot-swap unmounts the old panel first, so the old generation's
 * registry (module instance) drains exactly once.
 */
export function cancelInFlightWorkbenchRequests(): void {
  for (const controller of inFlight) controller.abort()
  inFlight.clear()
}

/**
 * Whether an error is the abort we ourselves issued (as opposed to a Host
 * or network failure). Callers that surface errors to the user must ignore
 * these — the panel is gone, so there is no one to tell.
 */
export function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { name?: unknown }).name === 'AbortError'
}