import { Client } from 'pg'
import { DATABASE_NAME, POSTGRES_URL } from './database-url.js'

/**
 * Runs statements on the server's own database, since the tests' one can't be dropped from inside it
 */
const onServer = async (...statements: string[]): Promise<void> => {
  const client = new Client({ connectionString: POSTGRES_URL })
  await client.connect()
  try {
    for (const statement of statements) {
      await client.query(statement)
    }
  } finally {
    await client.end()
  }
}

/**
 * Creates the database that the snippets connect to. It's one of the tests' own, so that the tables are in `public`,
 * where the libraries look for them.
 */
export const createDatabase = async (): Promise<void> =>
  onServer(
    `drop database if exists ${DATABASE_NAME} with (force)`,
    `create database ${DATABASE_NAME}`
  )

export const dropDatabase = async (): Promise<void> =>
  onServer(`drop database if exists ${DATABASE_NAME} with (force)`)
