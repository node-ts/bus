type JsonPrimitive = string | number | boolean | null | undefined | void
type AnyFunction =
  ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown)
/**
 * Whether a type is `any`
 * @internal
 */
export type IsAny<T> = 0 extends 1 & T ? true : false
type FieldName<T> = keyof T & (string | number)

/** The path of a field inside `TPath`, such as `lines[].sku` */
export type FieldPath<
  TPath extends string,
  TKey extends string | number
> = string extends TKey
  ? `${TPath}[key]`
  : number extends TKey
    ? `${TPath}[key]`
    : TPath extends ''
      ? `${TKey}`
      : `${TPath}.${TKey}`

/**
 * Whether any field is a method, as on a class instance or a built-in such as Uint8Array, URL or Promise
 * @internal
 */
export type HasMethod<T> = true extends {
  [K in FieldName<T>]-?: IsAny<T[K]> extends true
    ? false
    : [T[K]] extends [null | undefined] // without strictNullChecks, null is in every type, functions included
      ? false
      : [Extract<T[K], AnyFunction>] extends [never]
        ? false
        : true
}[FieldName<T>]
  ? true
  : false

/** Private and protected members aren't in `keyof T`, so a type that has any isn't assignable from its public ones */
type HasHiddenMember<T> = { [K in keyof T]: T[K] } extends T ? false : true

/**
 * What JSON can't restore in a value, not looking at its fields or items: a description such as `Date`, or `never`.
 * Arrays come before the other objects: comparing one with Date or Map makes the compiler resolve all its methods.
 */
type UnrestoredKind<T> =
  IsAny<T> extends true
    ? never
    : T extends JsonPrimitive
      ? never
      : T extends readonly unknown[]
        ? never
        : T extends bigint
          ? 'bigint'
          : T extends symbol
            ? 'symbol'
            : T extends AnyFunction
              ? 'function'
              : T extends object
                ? HasMethod<T> extends true
                  ? T extends Date
                    ? 'Date'
                    : T extends ReadonlyMap<any, any>
                      ? 'Map'
                      : T extends ReadonlySet<any>
                        ? 'Set'
                        : 'class instance'
                  : HasHiddenMember<T> extends true
                    ? 'class instance'
                    : [T, keyof Error] extends [Error, keyof T] // its optional fields too, unlike `{ name; message }`
                      ? 'Error'
                      : never
                : never

/** JSON writes `undefined` in an array as `null` */
type UndefinedItem<T extends readonly unknown[]> = unknown extends T[number]
  ? never
  : undefined extends string // without strictNullChecks, undefined is in every type
    ? never
    : number extends T['length']
      ? undefined extends T[number]
        ? 'undefined'
        : never
      : never

/** A field's type, without `any` or `unknown`, which would hide the other fields in a union with them */
type KnownType<T> =
  IsAny<T> extends true ? never : unknown extends T ? never : T

/** The objects and arrays in a field's type. A branded string is an object too, but there's nothing inside it. */
type NestedObject<T> =
  KnownType<T> extends infer TKnown
    ? TKnown extends JsonPrimitive
      ? never
      : TKnown extends object
        ? TKnown
        : never
    : never

/** The objects and arrays directly inside each of a union of objects and arrays */
type NestedObjects<T> = T extends readonly unknown[]
  ? NestedObject<T[number]>
  : T extends object
    ? {
        [K in FieldName<T>]-?: NestedObject<T[K]>
      }[FieldName<T>]
    : never

/** The same, for whatever isn't an object */
type NestedKinds<T> = T extends readonly unknown[]
  ? UnrestoredKind<T[number]> | UndefinedItem<T>
  : T extends object
    ? { [K in FieldName<T>]-?: UnrestoredKind<T[K]> }[FieldName<T>]
    : never

type Unseen<T, TSeen> = T extends unknown
  ? (<G>() => G extends T ? 1 : 2) extends TSeen
    ? never
    : T
  : never

/**
 * Whether anything reachable from the types in `TLevel` can't be restored. It goes level by level, where a union
 * holds each type once, so each type is looked at once however many paths lead to it.
 */
type IsRestored<TLevel, TSeen> = [TLevel] extends [never]
  ? true
  : [NestedKinds<TLevel>] extends [never]
    ? IsRestored<
        Unseen<NestedObjects<TLevel>, TSeen>,
        | TSeen
        | (NestedObjects<TLevel> extends infer T
            ? T extends unknown
              ? <G>() => G extends T ? 1 : 2
              : never
            : never)
      >
    : false

/**
 * Names the paths IsRestored found something at. It follows every path, which in types that link to each other grows
 * with each level, so it stops at five.
 */
type UnrestoredPaths<
  T,
  TPath extends string,
  TSeen,
  TDepth extends unknown[] = []
> = T extends JsonPrimitive
  ? never
  : [UnrestoredKind<T>] extends [never]
    ? T extends object
      ? TDepth['length'] extends 5
        ? never
        : (<G>() => G extends T ? 1 : 2) extends TSeen
          ? never
          : T extends readonly unknown[]
            ? | UnrestoredPaths<
                  KnownType<T[number]>,
                  `${TPath}[]`,
                  TSeen | (<G>() => G extends T ? 1 : 2),
                  [...TDepth, 0]
                >
              | ([UndefinedItem<T>] extends [never]
                  ? never
                  : `${TPath}[] (undefined)`)
            : {
                [K in FieldName<T>]-?: UnrestoredPaths<
                  KnownType<T[K]>,
                  FieldPath<TPath, K>,
                  TSeen | (<G>() => G extends T ? 1 : 2),
                  [...TDepth, 0]
                >
              }[FieldName<T>]
      : never
    : `${TPath} (${UnrestoredKind<T>})`

/**
 * The fields of a message or workflow state that JSON can't restore, such as `'chargedAt (Date)'`, or `never` when
 * there are none, or when the message has a schema, which restores them
 * @internal
 */
export type UnrestoredFields<T, TPath extends string = ''> = T extends {
  $name: infer TName
  $version: { '~schema'?: string } // a number isn't assignable to this, which most messages stop at
}
  ? '~schema' extends keyof T['$version']
    ? string extends keyof T['$version'] // a $version typed any has every key
      ? UnrestoredByJson<T, TPath>
      : // Another name is of a message that copied the $version, and has no schema of its own
        [TName] extends [NonNullable<T['$version']['~schema']>]
        ? never
        : UnrestoredByJson<T, TPath>
    : UnrestoredByJson<T, TPath>
  : UnrestoredByJson<T, TPath>

/**
 * The same, for a message whose schema isn't applied, if it has one
 * @internal
 */
export type UnrestoredByJson<T, TPath extends string = ''> = T extends unknown
  ? | (HasHiddenMember<T> extends true
        ? 'a private or protected member (its type is hidden)'
        : never)
    | (string extends keyof T // an index signature has every key
        ? never
        : 'toJSON' extends keyof T
          ? 'toJSON() (replaces the fields)'
          : never)
    | {
        // A message or state is created from its prototype, so it keeps its own methods
        [K in FieldName<T>]-?: T[K] extends AnyFunction
          ? never
          : IsRestored<[T[K]], never> extends true
            ? never
            : UnrestoredPaths<
                  KnownType<T[K]>,
                  FieldPath<TPath, K>,
                  <G>() => G extends T ? 1 : 2
                > extends infer TPaths
              ? [TPaths] extends [never]
                ? `${FieldPath<TPath, K>} (contains a field JSON can't restore)`
                : TPaths
              : never
      }[FieldName<T>]
  : never
