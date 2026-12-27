declare const fieldNames: unique symbol // not exported

/**
 * A base message type that is transmitted over a transport. Declaring messages with this base class enables
 * efficient routing and dispatch to handlers.
 */
export abstract class Message {
  abstract readonly $name: string
  abstract readonly $version: number

  /**
   * Only exists in the types. TypeScript drops a type from an array or conditional when it has every field of another,
   * so `[ReserveStockHandler, SendReceiptHandler]` could hide that `SendReceipt` has a `Date`. This makes such messages
   * different enough to keep both, while each can still be used as the class it extends.
   */
  declare readonly [fieldNames]?: (message: {
    [K in keyof this & string]?: any
  }) => void
}
