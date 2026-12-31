import { AggregateStore, inMemoryStore } from '@node-ts/ddd'
import { Client } from './order-store.js'
import { Order } from './upgrading.js'

// Stand in for those of quick-start.ts, which exports nothing
export { Order }
export const store: AggregateStore<Order['state'], Client> = inMemoryStore()
