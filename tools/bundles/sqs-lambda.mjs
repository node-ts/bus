// The function that check-bundles.mjs bundles and runs to check that the SQS packages load without a banner
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import assert from 'node:assert/strict'

for (const loaded of [BusSqsLambdaReceiver, SqsTransport]) {
  assert.equal(typeof loaded, 'function')
}
