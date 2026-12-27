---
'@node-ts/bus-core': minor
---

**Breaking:** `BusInstance`'s constructor is private, so new bus options no longer change a public signature (#390). Get a bus from `Bus.configure()...build()`. `BusInstance` is still exported as a type, for `instanceof`, and as an injection token in NestJS and inversify 6 and 7. tsyringe, typedi and inversify 8 no longer type check it as a token: for tsyringe, cast it with `BusInstance as unknown as InjectionToken<BusInstance>` (for inversify 8, `ServiceIdentifier<BusInstance>`), and for typedi, use a string token. Replace `InstanceType<typeof BusInstance>` with `BusInstance`.
