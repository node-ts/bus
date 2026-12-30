/**
 * Stands in for the company that takes the payments. Set PAYMENT_PROVIDER to see what Billing does when it fails:
 * `flaky` fails the first call for each order, and `down` fails every call.
 */
const called = new Set<string>()
const callProvider = async (orderId: string): Promise<void> => {
  const mode = process.env.PAYMENT_PROVIDER
  const isFirstCall = !called.has(orderId)
  called.add(orderId)
  if (mode === 'down' || (mode === 'flaky' && isFirstCall)) {
    throw new Error("The payment provider didn't answer")
  }
}

const dollars = (amount: number) => `$${(amount / 100).toFixed(2)}`

export const paymentProvider = {
  /**
   * @param orderId the key that a real provider recognises a repeated call by, so that it charges once. A handler can run
   * again after the charge, such as when the process stops before it's done.
   */
  charge: async (orderId: string, amount: number): Promise<void> => {
    await callProvider(orderId)
    console.log(`Charged ${dollars(amount)} for ${orderId}`)
  },
  refund: async (orderId: string, amount: number): Promise<void> => {
    await callProvider(orderId)
    console.log(`Refunded ${dollars(amount)} for ${orderId}`)
  }
}
