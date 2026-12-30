/**
 * What a field added with `ctx.addTelemetryFields()` can be. A field that's `undefined` is left out.
 */
export type TelemetryFieldValue =
  string | number | boolean | bigint | Date | null | undefined

/**
 * Fields to add to the wide event and the OpenTelemetry process span of the message being handled, by name
 */
export type TelemetryFields = Readonly<Record<string, TelemetryFieldValue>>

/**
 * A field as it's reported, which JSON can hold: a `Date` is an ISO 8601 timestamp, and a `bigint`, `NaN` or `Infinity` is
 * text
 */
export type RecordedFieldValue = string | number | boolean | null
