import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  LambdaClient,
  waitUntilFunctionActiveV2
} from '@aws-sdk/client-lambda'
import { zipSync } from 'fflate'
import { readFileSync } from 'node:fs'
import { QUEUE_NAME } from './bus.js'
import { env } from './env.js'

// Creates the function on LocalStack. On AWS, use what you deploy with, such as CDK or Terraform, with the same settings.

const FunctionName = 'reservations'
const accountId = env('AWS_ACCOUNT_ID')
const lambda = new LambdaClient()

await lambda.send(
  new CreateFunctionCommand({
    FunctionName,
    // nodejs24.x on AWS. compose.yaml says why it's this on LocalStack.
    Runtime: 'nodejs20.x',
    Handler: 'index.handler',
    Code: {
      ZipFile: zipSync({ 'index.mjs': readFileSync('dist/function/index.mjs') })
    },
    // LocalStack doesn't check it. On AWS, it needs the permissions in
    // https://node-ts.github.io/bus/transports/sqs-lambda#installation
    Role: `arn:aws:iam::${accountId}:role/reservations`,
    // Lambda sets the region itself, but not the account
    Environment: { Variables: { AWS_ACCOUNT_ID: accountId } },
    // At most a sixth of the queue's visibility timeout, which is 30 seconds by default
    Timeout: 5
  })
)
await waitUntilFunctionActiveV2(
  { client: lambda, maxWaitTime: 300 },
  { FunctionName }
)

// Has Lambda read the queue
await lambda.send(
  new CreateEventSourceMappingCommand({
    FunctionName,
    EventSourceArn: `arn:aws:sqs:${env('AWS_REGION')}:${accountId}:${QUEUE_NAME}`,
    // The other half of `reportBatchItemFailures` in bus.ts. Without it, Lambda deletes messages that failed.
    FunctionResponseTypes: ['ReportBatchItemFailures']
  })
)
console.log(`Deployed ${FunctionName}, which reads the queue ${QUEUE_NAME}`)
