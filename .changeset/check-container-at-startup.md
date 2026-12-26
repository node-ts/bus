---
'@node-ts/bus-core': minor
'@node-ts/bus-nestjs': minor
---

Class handlers and workflows the container can't resolve are found when the bus starts, not when a message arrives for them (#356):

- `ContainerAdapter` has an optional `isRegistered(type)`, which says whether `get` can return an instance of a class, such as `type => container.isBound(type)` with inversify. When the adapter has it, `initialize()` calls it for every class handler and class workflow, before connecting or provisioning anything, and throws the new `ContainerRegistrationsMissing`, listing every class it returns `false` for. Leave it out if the container constructs classes that aren't registered.
- `nestContainer()` in `@node-ts/bus-nestjs` implements it, so a class added in the `configure` or `useFactory` of `BusModule` that isn't a provider now stops the application from starting. Classes registered in any other way still throw `BusClassNotProvided`.

**Breaking:** without a container, `build()` also throws `ContainerNotRegistered` for a class workflow whose constructor takes arguments, as it does for a class handler. The bus used to construct it with no arguments. Optional parameters count, and those with a default value don't. The error's `classHandlerName` is now `className`. See `MIGRATING.md`.
