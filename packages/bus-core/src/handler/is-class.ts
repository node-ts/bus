/**
 * Whether a value was declared with `class`, which can only be called with `new`, rather than being a function. The
 * `prototype` of a class can't be reassigned, but nor can a frozen function's, so its source is checked too. A class
 * compiled to ES5 is a function, and can't be told from one. Internal: it isn't exported from the package.
 */
export const isClass = (value: unknown): boolean =>
  typeof value === 'function' &&
  Object.getOwnPropertyDescriptor(value, 'prototype')?.writable === false &&
  /^class\b/.test(Function.prototype.toString.call(value))
