import { UnreliableServer } from '@node-ts/bus-test'
import { ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import {
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorAddress
} from './test'

jest.setTimeout(60_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe.each([
    ['while it connects', false],
    ['while it receives', true]
  ])('when Pub/Sub stops answering %s', (_, isStarted) => {
    let server: UnreliableServer
    let service: ChildProcess

    beforeAll(async () => {
      server = new UnreliableServer(emulatorAddress())
      const { host, port } = await server.listen()
      server.mode = isStarted ? 'up' : 'frozen'
      service = fork(join(__dirname, 'test/closing-service.mts'), {
        env: {
          ...process.env,
          PROJECT_ID: projectId,
          API_ENDPOINT: `http://${host}:${port}`,
          IS_STARTED: String(isStarted)
        }
      })
      await once(service, 'message')
      await server.connected()
      server.mode = 'frozen'
    })

    afterAll(async () => {
      service.kill('SIGKILL')
      await server.close()
    })

    it('should let the process end once it is disposed', async () => {
      const ended = once(service, 'exit')
      service.send('close')
      await expect(ended).resolves.toEqual([0, null])
    })
  })
})
