/**
 * Whether a value was declared with `class`, which can only be called with `new`, rather than being a function. The
 * `prototype` of a class can't be reassigned, unlike a function's, and arrow functions have none. Internal: it isn't
 * exported from the package.
 */
export const isClass = (value: unknown): boolean =>
  typeof value === 'function' &&
  Object.getOwnPropertyDescriptor(value, 'prototype')?.writable === false
