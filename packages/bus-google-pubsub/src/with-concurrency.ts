/**
 * The most requests that are made at once to create, check and delete topics and subscriptions. A project can make 6,000 of
 * them a minute, for all its services.
 */
export const ADMINISTRATION_CONCURRENCY = 10

/**
 * Maps items with an async function, running at most `concurrency` at once, keeping their order. On the first
 * failure no more items are started, and it rejects with that error once those already running have settled.
 */
export const mapWithConcurrency = async <TItem, TResult>(
  items: TItem[],
  concurrency: number,
  map: (item: TItem) => Promise<TResult>
): Promise<TResult[]> => {
  let failure: { error: unknown } | undefined
  const settled = await settleWithConcurrency(
    items,
    concurrency,
    async item => {
      try {
        return await map(item)
      } catch (error) {
        failure ??= { error }
        throw error
      }
    },
    () => !!failure
  )
  if (failure) {
    throw failure.error
  }
  return settled.map(
    result => (result as PromiseFulfilledResult<TResult>).value
  )
}

/**
 * Maps items with an async function, running at most `concurrency` at once, and settles every one, keeping their
 * order. Items aren't started once `stop` returns true.
 */
export const settleWithConcurrency = async <TItem, TResult>(
  items: TItem[],
  concurrency: number,
  map: (item: TItem) => Promise<TResult>,
  stop: () => boolean = () => false
): Promise<PromiseSettledResult<TResult>[]> => {
  const results: PromiseSettledResult<TResult>[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop()) {
      const index = next++
      try {
        results[index] = { status: 'fulfilled', value: await map(items[index]) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  )
  return results
}
