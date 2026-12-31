/**
 * Whether any SQL is worth reading. Most has none of these words.
 */
const COMMAND = /\b(?:begin|start|commit|end|rollback|abort|prepare)\b/i

/**
 * Finds a statement that begins or ends a transaction by its first three words. Going back to a savepoint doesn't end it,
 * and `prepare transaction as ...` prepares a statement with that name.
 */
const TRANSACTION_STATEMENT =
  /^(?:begin|start transaction|commit|end|abort|prepare transaction$|rollback(?!(?: work| transaction)? to\b))\b/

/**
 * The next part of a query: spaces, a comment, a string, a quoted name, a dollar-quoted string, a word, a parameter, or
 * another character. It matches none of these if it isn't certain where one ends: a comment with another in it, or a string
 * with a backslash, which the connection's `standard_conforming_strings` gives a meaning.
 */
const PART =
  /[ \t\n\r\f\v]+|--[^\n\r]*|\/\*(?:(?!\/\*)[^])*?\*\/|'[^'\\]*'|"[^"]*"|(\$(?:[a-zA-Z_\x80-\uffff][\w\x80-\uffff]*)?\$)[^]*?\1|([a-zA-Z_\x80-\uffff][\w$\x80-\uffff]*)|\$\d+|\/(?!\*)|[^'"$/]/y

/**
 * Finds a statement that begins or ends a transaction, wherever it is in a query of several. It goes by the first words of
 * each, so it's not one that only has such a word, as in a string, a name or a function body.
 *
 * It stops reading where it can't tell what follows, so what it finds can always be refused, but it can miss one.
 * @param sql the text of a query, if it has any
 * @returns its command, such as `commit`
 */
export const findTransactionStatement = (sql: unknown): string | undefined => {
  if (typeof sql !== 'string' || !COMMAND.test(sql)) {
    return undefined
  }
  const part = new RegExp(PART)
  let words: string[] = []
  let match = part.exec(sql)
  while (match) {
    const word = match[2]?.toLowerCase()
    if (match[0] === ';') {
      if (TRANSACTION_STATEMENT.test(words.join(' '))) {
        break
      }
      words = []
    } else if (word === 'atomic' && words.at(-1) === 'begin') {
      // The body of a function, which has statements of its own and an "end"
      break
    } else if (word) {
      words.push(word)
    }
    match = part.exec(sql)
  }
  return TRANSACTION_STATEMENT.exec(words.join(' '))?.[0]
}
