import { isDate } from './util'

/**
 * What comes before the contents of an object, so that `[]` and `{}` differ
 */
enum Kind {
  Array = 'array',
  Date = 'date',
  Object = 'object'
}

/**
 * How many prototypes a value has. An instance of a class has more than plain data of its kind.
 */
const countPrototypes = (value: object): number => {
  const prototype: object | null = Object.getPrototypeOf(value)
  return prototype ? 1 + countPrototypes(prototype) : 0
}

/**
 * @returns what kind of plain data it is, or `undefined` for anything else. Classes from another realm count too, such as
 * in Jest, so it doesn't use `instanceof`.
 */
const kindOf = (value: object): Kind | undefined => {
  const numPrototypes = countPrototypes(value)
  if (Array.isArray(value)) {
    return numPrototypes === 2 ? Kind.Array : undefined
  }
  if (isDate(value)) {
    return numPrototypes === 2 ? Kind.Date : undefined
  }
  return numPrototypes < 2 ? Kind.Object : undefined
}

/**
 * Lists all that a state consists of, to find out later whether it changed, even in place.
 * @returns the list, or `undefined` if part of a change to it could be missed: the state isn't plain data, such as an
 * instance of a class, whose fields can be private, or it has the same object twice
 */
export const contentsOf = (state: object): unknown[] | undefined => {
  const contents: unknown[] = []
  const seen = new Set<object>()

  const add = (value: unknown): boolean => {
    if (typeof value === 'function') {
      return false
    }
    if (typeof value !== 'object' || value === null) {
      contents.push(value)
      return true
    }
    const kind = kindOf(value)
    if (!kind || seen.has(value)) {
      return false
    }
    seen.add(value)
    const keys = Reflect.ownKeys(value)
    contents.push(kind, keys.length)
    if (kind === Kind.Date) {
      contents.push((value as Date).getTime())
    }
    return keys.every(key => {
      contents.push(key)
      return add(value[key as keyof typeof value])
    })
  }

  return add(state) ? contents : undefined
}

/**
 * @returns whether nothing changed between the two, for certain
 */
export const isUnchanged = (
  before: unknown[] | undefined,
  after: unknown[] | undefined
): boolean =>
  before !== undefined &&
  after !== undefined &&
  before.length === after.length &&
  before.every((value, index) => Object.is(value, after[index]))
