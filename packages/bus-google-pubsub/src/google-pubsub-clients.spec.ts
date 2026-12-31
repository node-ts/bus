import { GooglePubSubClients, PubSubClient } from './google-pubsub-clients'
import { StatusCode } from './pubsub-error'

const client = (isEmulator: boolean) =>
  new GooglePubSubClients('test-project', {
    isEmulator,
    projectId: 'test-project',
    getClientConfig: async () => ({})
  } satisfies PubSubClient)

describe('administration deadlines', () => {
  it('keeps the ordinary deadline on Cloud Pub/Sub', async () => {
    const clients = client(false)
    await expect(
      clients.administrationRequest('check', 60_000, async options => {
        expect(options.timeout).toBe(59_800)
        return 'ok'
      })
    ).resolves.toBe('ok')
  })

  it('shortens the emulator startup deadline only until an answer', async () => {
    const clients = client(true)
    await expect(
      clients.administrationRequest('create', 60_000, async options => {
        expect(options.timeout).toBe(4_800)
        return 'ok'
      })
    ).resolves.toBe('ok')
    await expect(
      clients.administrationRequest('check', 60_000, async options => {
        expect(options.timeout).toBe(59_800)
        return 'ok'
      })
    ).resolves.toBe('ok')
  })

  it('does not change the deadline of an ordinary initial request', async () => {
    const clients = client(true)
    await expect(
      clients.request('pull', 60_000, async options => {
        expect(options.timeout).toBe(59_800)
        return 'ok'
      })
    ).resolves.toBe('ok')
  })

  it('retains a normal broker error and treats it as an answer', async () => {
    const clients = client(true)
    const error = Object.assign(new Error('not found'), {
      code: StatusCode.NotFound
    })
    await expect(
      clients.administrationRequest('check', 60_000, async () => {
        throw error
      })
    ).rejects.toBe(error)
    expect(error.message).toBe('not found')
    await expect(
      clients.administrationRequest('check', 60_000, async options => {
        expect(options.timeout).toBe(59_800)
        return 'ok'
      })
    ).resolves.toBe('ok')
  })
})
