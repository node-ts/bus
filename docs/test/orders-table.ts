import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The table as the stores guide shows it
 */
export const CREATE_ORDERS = readFileSync(
  join(__dirname, '../snippets/ddd/orders.sql'),
  'utf8'
)
