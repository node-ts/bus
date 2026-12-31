---
'@node-ts/bus-core': minor
---

**Breaking:** `defaultRecoverability()` throws `UnrecoverableErrorTypeInvalid` when something in `unrecoverable` isn't a class of error, such as the `undefined` left by a removed export or a circular import. Before, the policy could fail for every message, which dead-lettered each on its first failure.

See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#defaultrecoverability-checks-unrecoverable).
