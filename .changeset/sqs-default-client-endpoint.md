---
'@node-ts/bus-sqs': minor
---

**Breaking:** the default `SQSClient` no longer sends requests for a queue to the public AWS endpoint when another endpoint is only set in the environment (#367). Every SQS request now goes to the endpoint the environment sets:

- `AWS_ENDPOINT_URL` or `AWS_ENDPOINT_URL_SQS`, such as LocalStack or a VPC endpoint.
- FIPS or dual-stack endpoints, with `AWS_USE_FIPS_ENDPOINT` or `AWS_USE_DUALSTACK_ENDPOINT`. Requests for a queue used to ignore these settings, so check your network and IAM policies allow those endpoints.

An `SQSClient` you pass in still sends its own requests where it did before. For it to use an endpoint from the environment, set `useQueueUrlAsEndpoint: false` on it, or set `endpoint`.

Replies to queues in other regions follow the same setting as the main client. With the default client, or one with `useQueueUrlAsEndpoint: false`, they go to the environment's endpoint too, so they fail when:

- it's a VPC endpoint, which only serves its own region
- FIPS is turned on and SQS has no FIPS endpoint in the queue's region

To reply across regions in those cases, pass an `SQSClient` with neither setting. All of its requests for a queue, including your own service's, then go to the public endpoint of the queue's region.
