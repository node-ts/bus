import { credsAuthenticator } from '@nats-io/transport-node'
import { NatsTransport } from '@node-ts/bus-nats'
import { readFileSync } from 'node:fs'

export const natsTransport = new NatsTransport({
  queueName: 'reservations-service',
  connection: {
    servers: ['nats-1:4222', 'nats-2:4222', 'nats-3:4222'],
    authenticator: credsAuthenticator(readFileSync('/run/secrets/nats.creds')),
    // Only for a certificate that Node.js doesn't trust, such as a self-signed one
    tls: { caFile: '/run/secrets/nats-ca.pem' }
  }
})
