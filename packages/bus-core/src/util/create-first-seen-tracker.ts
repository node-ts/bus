// Names come from senders, so what's remembered has to be bounded
const MAX_TRACKED_NAMES = 1_000

/**
 * Tracks which message names have been seen, to warn once for each
 * @returns a function that is true the first time it's given a name. Anything but a string counts as `undefined`, and
 * once 1,000 names are tracked it's false for every new one.
 */
export const createFirstSeenTracker = (): ((name: unknown) => boolean) => {
  const seen = new Set<string | undefined>()

  return name => {
    const key = typeof name === 'string' ? name : undefined
    if (seen.has(key) || seen.size >= MAX_TRACKED_NAMES) {
      return false
    }
    seen.add(key)
    return true
  }
}
