// @ts-check
import eslint from '@eslint/js'
import prettier from 'eslint-config-prettier'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      'docs/api/**',
      'docs/.vitepress/cache/**',
      '.claude/worktrees/**',
      // Type checked against the packed packages by tools/check-packages.mjs
      'tools/types/**'
    ]
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      globals: globals.node
    },
    rules: {
      // `if (!!this.busInstance)` is the house style for BusConfiguration guards
      'no-extra-boolean-cast': 'off',
      // Public APIs take arbitrary payloads, and the specs lean on `as any`
      '@typescript-eslint/no-explicit-any': 'off',
      // `{}` is the default for the public transport message generics
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ]
    }
  },
  {
    files: ['**/*.ts', '**/*.mts'],
    languageOptions: {
      parserOptions: {
        // The docs have their own tsconfigs: the snippets and the VitePress config, what's compiled as an ES module app, and the tests.
        // So does the template of the apps that create-bus-app creates. The examples share one.
        project: [
          './tsconfig.eslint.json',
          './docs/tsconfig.json',
          './docs/esm/tsconfig.json',
          './docs/cjs/tsconfig.json',
          './docs/test/tsconfig.json',
          './packages/create-bus-app/template/frameworks/none/tsconfig.json',
          './packages/create-bus-app/template/frameworks/nestjs/tsconfig.json',
          './examples/tsconfig.eslint.json'
        ],
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error'
    }
  },
  {
    // node:test waits for the promises that its functions return
    files: [
      'packages/create-bus-app/template/**/*.test.ts',
      'examples/**/*.test.ts'
    ],
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: 'test' }
          ]
        }
      ]
    }
  },
  prettier
)
