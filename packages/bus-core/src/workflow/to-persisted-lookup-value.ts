import { JsonSerializer, Serializer } from '../serialization'
import { WorkflowStateQuery } from './persistence'

/**
 * Converts the value a `MessageWorkflowMapping` `lookup` returned to the plain JSON value a persistence compares, as
 * the serializer writes it in workflow state: a Date is its ISO string and a bigint its digits.
 *
 * The value usually comes from a message, so at runtime it can be anything, whatever the lookup's type says. Only a
 * string, a number or a boolean can be compared the same way by every persistence, so nothing else reaches one.
 * `undefined`, `null` and `''` can't be found either: a message without a value belongs to no workflow instance, not
 * to every instance whose field is missing or empty.
 * @param value the value the lookup returned
 * @param serializer the serializer of the bus, which writes its workflow state
 * @returns the value to look for, or `undefined` if no instance can have it
 */
export const toPersistedLookupValue = (
  value: unknown,
  serializer: Serializer = new JsonSerializer()
): WorkflowStateQuery['value'] | undefined => {
  const isScalar = ['string', 'number', 'boolean'].includes(typeof value)
  const persisted = isScalar ? value : toPlainValue(value, serializer)
  switch (typeof persisted) {
    case 'string':
      return persisted || undefined
    case 'number':
      // JSON has no NaN or Infinity, so no stored field has one
      return Number.isFinite(persisted) ? persisted : undefined
    case 'boolean':
      return persisted
    default:
      return undefined
  }
}

const toPlainValue = (value: unknown, serializer: Serializer): unknown => {
  if (typeof value !== 'bigint' && !(value instanceof Date)) {
    return undefined
  }
  return (serializer.toPlain({ value }) as { value: unknown }).value
}
