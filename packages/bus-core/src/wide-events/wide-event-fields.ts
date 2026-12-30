/**
 * What a field added with `ctx.addWideEventFields()` can be. A field that's `undefined` is left out.
 */
export type WideEventFieldValue =
  string | number | boolean | bigint | Date | null | undefined

/**
 * Fields to add to the wide event of the message being handled, by name
 */
export type WideEventFields = Readonly<Record<string, WideEventFieldValue>>

/**
 * A field as it's reported, which JSON can hold: a `Date` is an ISO 8601 timestamp, and a `bigint`, `NaN` or `Infinity` is
 * text
 */
export type RecordedFieldValue = string | number | boolean | null
