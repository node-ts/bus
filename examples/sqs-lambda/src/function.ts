import type { SQSHandler } from 'aws-lambda'
import { busConfiguration } from './bus.js'

// Runs once for each instance of the function, when it starts
const bus = busConfiguration().build()
await bus.initialize()

export const handler: SQSHandler = event => bus.receive(event)
