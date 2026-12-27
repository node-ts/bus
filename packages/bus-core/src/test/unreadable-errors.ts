const NESTED_DEPTH = 5_000

/**
 * An array nested so deeply that `JSON.stringify` runs out of stack writing it, though `JSON.parse` can read it
 */
export const deeplyNested = (): unknown =>
  JSON.parse(`${'['.repeat(NESTED_DEPTH)}${']'.repeat(NESTED_DEPTH)}`)

const revokedProxy = (): unknown => {
  const { proxy, revoke } = Proxy.revocable(new Error('Revoked'), {})
  revoke()
  return proxy
}

const revokedFunctionProxy = (): unknown => {
  const { proxy, revoke } = Proxy.revocable(() => undefined, {})
  revoke()
  return proxy
}

const throwOnRead = (): never => {
  throw new Error('Getter failed')
}

/**
 * Values a handler could throw that can't be serialized, or turned into text, the usual way
 */
export const unreadableErrors: { name: string; create: () => unknown }[] = [
  {
    name: 'an error with deeply nested data',
    create: () =>
      Object.assign(new Error('Handler failed'), { data: deeplyNested() })
  },
  {
    name: 'an error with a deeply nested name',
    create: () =>
      Object.assign(new Error('Handler failed'), { name: deeplyNested() })
  },
  {
    name: 'an error with a deeply nested message',
    create: () => Object.assign(new Error(), { message: deeplyNested() })
  },
  {
    name: 'an error with a deeply nested stack',
    create: () =>
      Object.assign(new Error('Handler failed'), { stack: deeplyNested() })
  },
  {
    name: 'an error with a getter that throws',
    create: () =>
      Object.defineProperty(new Error('Handler failed'), 'data', {
        enumerable: true,
        get: throwOnRead
      })
  },
  {
    name: 'an error whose name, message and stack throw when read',
    create: () =>
      Object.defineProperties(new Error(), {
        name: { get: throwOnRead },
        message: { get: throwOnRead },
        stack: { get: throwOnRead }
      })
  },
  {
    name: 'an error with a toJSON that throws',
    create: () =>
      Object.assign(new Error('Handler failed'), { toJSON: throwOnRead })
  },
  {
    name: 'an error without a constructor',
    create: () =>
      Object.assign(new Error('Handler failed'), { constructor: undefined })
  },
  { name: 'an object without a prototype', create: () => Object.create(null) },
  { name: 'a deeply nested array', create: deeplyNested },
  { name: 'a revoked proxy', create: revokedProxy },
  { name: 'a revoked function proxy', create: revokedFunctionProxy }
]
