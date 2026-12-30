import type { Config } from 'jest'

// Far from UTC, so that a date read in the wrong time zone is a day out
process.env.TZ = 'Australia/Sydney'

// Runs what the pages show against real databases, with `pnpm docs:test`. The root config leaves docs/ out.
const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testRegex: 'test/.+\\.integration\\.ts$',
  setupFiles: ['<rootDir>/test/database-url.ts'],
  setupFilesAfterEnv: ['<rootDir>/../test/setup.ts'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      { tsconfig: 'test/tsconfig.json', diagnostics: { ignoreCodes: [151002] } }
    ]
  }
}

export default config
