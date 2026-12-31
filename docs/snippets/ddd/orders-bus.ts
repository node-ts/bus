import { BusContext, Repository } from '@node-ts/ddd'
import { Order } from './order.js'

// #region orders
export abstract class Orders implements Repository<Order, BusContext> {
  abstract add: Repository<Order, BusContext>['add']
  abstract change: Repository<Order, BusContext>['change']
}
// #endregion orders
