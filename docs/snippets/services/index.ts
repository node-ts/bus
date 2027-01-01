// Stand-ins for an application's own services, so the snippets compile. Only
// the quick start's reservation-service.ts is shown on the site.
export * from './reservation-service.js'

export const paymentService = {
  charge: async (_creditCardToken: string, _amount: number): Promise<void> => {}
}

export const paymentProvider = {
  /**
   * Charges a customer, or does nothing if it already did with the key
   */
  charge: async (_payment: {
    amount: number
    idempotencyKey: string
  }): Promise<void> => {}
}

export const creditService = {
  /**
   * Resolves with whether the customer has the credit for the amount
   */
  check: async (_customerId: string, _amount: number): Promise<boolean> => true
}

export const receiptService = {
  record: async (_creditCardToken: string, _amount: number): Promise<void> => {}
}

export const shippingService = {
  ship: async (_itemId: string, _customerId: string): Promise<void> => {}
}

export const courier = {
  /**
   * Books a parcel, or does nothing if one was already booked with the reference
   */
  bookParcel: async (_parcel: {
    reference: string | undefined
    itemId: string
    customerId: string
  }): Promise<void> => {}
}

export const taskScheduler = {
  /**
   * Starts a container task, and resolves with its id once it's been placed
   */
  runTask: async (_image: string, _args: string[]): Promise<string> => 'task-1'
}

export const auditLog = {
  write: async (_entry: Record<string, unknown>): Promise<void> => {}
}

export const documentStore = {
  read: async (_key: string): Promise<string> => ''
}
