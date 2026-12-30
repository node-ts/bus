// The snippets connect to DATABASE_URL, as an application does, and read it as they're imported. So jest runs this file
// before the tests.
export const POSTGRES_URL =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

export const DATABASE_NAME = 'docs_orms'

const databaseUrl = new URL(POSTGRES_URL)
databaseUrl.pathname = `/${DATABASE_NAME}`
process.env.DATABASE_URL = databaseUrl.href
