import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'

/**
 * Calls a function with each client of a type before its first request, so a test can add middleware to the clients
 * that a transport creates itself. Use it before the clients send anything.
 * @param clientType the type of client to watch for
 * @param prepare called once with each client that sends
 * @returns a function that stops it
 */
export const onFirstSend = <TClient extends SQSClient | SNSClient>(
  clientType: { prototype: TClient },
  prepare: (client: TClient) => void
): (() => void) => {
  const prototype = clientType.prototype as {
    send: (...args: unknown[]) => unknown
  }
  const { send } = prototype
  const prepared = new WeakSet<TClient>()
  const spy = jest.spyOn(prototype, 'send').mockImplementation(function (
    this: TClient,
    ...args
  ) {
    if (!prepared.has(this)) {
      prepared.add(this)
      prepare(this)
    }
    return send.apply(this, args)
  })
  return () => spy.mockRestore()
}
