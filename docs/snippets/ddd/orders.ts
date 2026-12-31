import { BusContext, Repository } from '@node-ts/ddd'
import { Order } from './order.js'

// #region orders
/** An interface is gone once it's compiled, so a container needs a class to find the repository by */
export abstract class Orders implements Repository<Order, BusContext> {
  abstract add: Repository<Order, BusContext>['add']
  abstract change: Repository<Order, BusContext>['change']
}
// #endregion orders
