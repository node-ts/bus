import { Repository } from '@node-ts/ddd'
import { Client } from './order-store.js'
import { Order } from './order.js'

// #region orders
/** An interface is gone once it's compiled, so a container needs a class to find the repository by */
export abstract class Orders implements Repository<Order, Client> {
  abstract add: Repository<Order, Client>['add']
  abstract change: Repository<Order, Client>['change']
}
// #endregion orders
