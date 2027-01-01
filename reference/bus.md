> These are the docs of 1.x, which is unmaintained; for 2.x see https://node-ts.github.io/bus.

# Bus

**Bus** is used as an entry point to configure a new [BusInstance](businstance.md).

### Bus.configure()

Create a new [BusConfiguration](busconfiguration.md) in order to initialize a new [BusInstance](businstance.md).

```typescript
import { Bus } from '@node-ts/bus-core'

const busConfiguration = Bus.configure()
```
