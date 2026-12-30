import { createHash } from '../util/node-builtins'

/**
 * Makes the same UUID from the same texts every time, in the version that's for a format of one's own (8)
 * @param parts the texts. How they're split matters.
 */
export const hashedUuid = (...parts: string[]): string =>
  createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-8$3-a$4-$5')
