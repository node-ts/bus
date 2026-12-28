/**
 * The Node.js built-ins that bus-core uses. Import them from here rather than from Node.js: this package is compiled to
 * CommonJS, and esbuild can't turn its `require('node:util')` into an import, so an ES module bundle of an application
 * would throw `Dynamic require of "node:util" is not supported` when it starts.
 */
export const { AsyncLocalStorage } =
  process.getBuiltinModule('node:async_hooks')
export const { EventEmitter } = process.getBuiltinModule('node:events')
export const { format, inspect } = process.getBuiltinModule('node:util')
export const { randomUUID } = process.getBuiltinModule('node:crypto')
export const { setTimeout } = process.getBuiltinModule('node:timers/promises')
