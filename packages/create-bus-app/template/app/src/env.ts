import { existsSync } from 'node:fs'

// Only your machine has a .env. Elsewhere, the environment has the settings.
if (existsSync('.env')) {
  process.loadEnvFile()
}

/**
 * Reads a setting, and fails if it's missing rather than connecting to the wrong place
 */
export const env = (name: string): string => {
  const value = process.env[name]
  if (!value) {
    throw new Error(
      `Set the environment variable ${name}. .env has an example.`
    )
  }
  return value
}
