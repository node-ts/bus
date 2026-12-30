/**
 * The Node.js built-ins that bus-core uses. Import them from here rather than from Node.js: this package is compiled to
 * CommonJS, and esbuild can't turn its `require('node:util')` into an import, so an ES module bundle of an application
 * would throw `Dynamic require of "node:util" is not supported` when it starts.
 */
export const { AsyncLocalStorage } =
  process.getBuiltinModule('node:async_hooks')
export const { EventEmitter } = process.getBuiltinModule('node:events')
export const { format, inspect } = process.getBuiltinModule('node:util')

// Read from their module on each call, so that tests can replace them there
const crypto = process.getBuiltinModule('node:crypto')
const timers = process.getBuiltinModule('node:timers/promises')
export const randomUUID: typeof crypto.randomUUID = options =>
  crypto.randomUUID(options)
export const createHash: typeof crypto.createHash = (...args) =>
  crypto.createHash(...args)
export const setTimeout: typeof timers.setTimeout = async (...args) =>
  timers.setTimeout(...args)
