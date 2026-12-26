---
'@node-ts/bus-sqs': patch
---

Fix the default `SQSClient` sending requests for a queue to real AWS when the endpoint is only set in the environment (#367). With `AWS_ENDPOINT_URL` or `AWS_ENDPOINT_URL_SQS` set, such as to LocalStack, every SQS request now goes to that endpoint. FIPS endpoints turned on with `AWS_USE_FIPS_ENDPOINT` are now used too.

- An `SQSClient` you pass in isn't changed: set `endpoint` or `useQueueUrlAsEndpoint: false` on it to use another endpoint.
- If `AWS_ENDPOINT_URL_SQS` or `AWS_ENDPOINT_URL` is a VPC endpoint, replies to queues in other regions now go to it as well, and it only serves its own region. To reply across regions, pass an `SQSClient` without `useQueueUrlAsEndpoint: false`.
