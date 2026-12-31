/**
 * The Node.js built-ins that this package uses. Import them from here rather than from Node.js: the package is compiled
 * to CommonJS, and esbuild can't turn its `require('node:util')` into an import, so an ES module bundle of an
 * application would throw when it starts.
 */
export const {
  isDeepStrictEqual,
  types: { isDate }
} = process.getBuiltinModule('node:util')
