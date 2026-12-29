import { existsSync } from 'node:fs'

// The settings for your machine. A variable that's already set is kept, so the environment wins, then .env.local.
for (const file of ['../.env.local', '../.env']) {
  if (existsSync(file)) {
    process.loadEnvFile(file)
  }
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
