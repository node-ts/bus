/**
 * Shortens text to a number of characters, ending it with `…` if anything was cut off
 */
export const truncateText = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
