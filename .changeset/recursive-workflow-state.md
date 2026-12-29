---
'@node-ts/bus-core': patch
---

A workflow state can hold types that refer to themselves, directly, through an array, a second type or a generic, and many types that link to each other (#403). `startedBy()` and `when()` failed with `Type instantiation is excessively deep and possibly infinite` (TS2589) for these, and in class workflows too when a handler returned the recursive field or was annotated with `Partial<State>`.

- A field whose type is a union, such as `{ type: 'all'; rules: Rule[] } | { type: 'equals'; expected: string }`, takes the fields of each of its types. They were reported as not in the state. A field that none of them has is now always reported: a `string | Customer` field refuses a value with more fields than `Customer`, as a `Customer` field does.
- The path of a field in an array is reported as `lines[].sku`, rather than `lines.[]sku`.
- Fields more than 20 levels deep in the state are no longer checked.
