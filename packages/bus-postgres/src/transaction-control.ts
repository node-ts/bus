/**
 * A statement that begins or ends a transaction, after any whitespace and comments. `rollback to` only undoes work
 * since a savepoint, so it isn't one.
 */
const TRANSACTION_CONTROL =
  /^(?:\s|--.*\n|\/\*[^]*?\*\/)*(begin|start\s+transaction|commit|end|abort|rollback(?!\s+(?:(?:work|transaction)\s+)?to\b)|prepare\s+transaction)\b/i

/**
 * Finds whether a query begins or ends a transaction. Only the start of its text is looked at, so one after another
 * statement in the same text isn't found.
 * @param query the first argument of a `pg` client's `query`: the text, or an object with it, such as a cursor
 * @returns the statement in lower case, such as `commit`, or `undefined` if it's any other
 */
export const findTransactionControl = (query: unknown): string | undefined => {
  const text =
    typeof query === 'string'
      ? query
      : (query as { text?: unknown } | undefined)?.text
  return typeof text === 'string'
    ? TRANSACTION_CONTROL.exec(text)?.[1].toLowerCase().replace(/\s+/g, ' ')
    : undefined
}
