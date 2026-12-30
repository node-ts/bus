import { isInstanceOf, readOr } from '../util/error-text'
import { truncateText } from '../util/truncate-text'
import {
  RecordedFieldValue,
  WideEventFields,
  WideEventFieldValue
} from './wide-event-fields'

const MAX_FIELDS = 50
const MAX_NAME_LENGTH = 200
const MAX_VALUE_LENGTH = 1_000

const toRecordedValue = (
  value: Exclude<WideEventFieldValue, undefined>
): RecordedFieldValue => {
  switch (typeof value) {
    case 'string':
      return truncateText(value, MAX_VALUE_LENGTH)
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'bigint':
      return truncateText(String(value), MAX_VALUE_LENGTH)
  }
  if (value === null) {
    return null
  }
  // JavaScript can pass anything, which is named rather than read, since that could throw or take long
  return isInstanceOf(value, Date)
    ? readOr(() => value.toISOString(), 'Invalid Date')
    : `[Unsupported: ${typeof value}]`
}

/**
 * The fields added while one message is handled, of which there are only so many, and each only so long. A name that's
 * added again gets the later value.
 */
export class FieldSet {
  private readonly values = new Map<string, RecordedFieldValue>()
  private numDropped = 0

  /**
   * How many times a field was left out because there were too many
   */
  get dropped(): number {
    return this.numDropped
  }

  /**
   * Adds fields. It never throws, whatever it's given.
   */
  add(fields: WideEventFields): void {
    // A getter could throw, and JavaScript could pass nothing at all
    for (const [key, value] of readOr(() => Object.entries(fields), [])) {
      if (value === undefined) {
        continue
      }
      const name = truncateText(key, MAX_NAME_LENGTH)
      if (!this.values.has(name) && this.values.size >= MAX_FIELDS) {
        this.numDropped++
        continue
      }
      this.values.set(name, toRecordedValue(value))
    }
  }

  toObject(): Record<string, RecordedFieldValue> {
    return Object.fromEntries(this.values)
  }
}
