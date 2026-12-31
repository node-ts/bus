---
title: Deploying
titleTemplate: ':title without losing messages | @node-ts/bus'
description: Provision, roll out, then prune. How to deploy a new version of a service without losing messages, with health checks, in containers and on Kubernetes.
---

# Deploying

Deploy a new version of a service in three steps, in this order:

1. **Provision** with the new version, before any instance of it starts. This creates what the new version needs, and leaves what the old one uses:

   ```sh
   npx bus provision dist/bus-configuration.js --export busConfiguration
   ```

2. **Roll out** the new version, a few instances at a time. Wait until each is [ready](#health-checks), and give the old ones [time to finish their messages](#in-containers).
3. **Prune**, once no instance of the old version is running, if the new one handles fewer messages. This removes the subscriptions that nothing uses any more:

   ```sh
   npx bus prune dist/bus-configuration.js --export busConfiguration --apply
   ```

Steps 1 and 3 run in your deployment pipeline, with credentials that may create and remove queues and tables. The service has others, which [can't](/guide/provisioning). Steps 1 and 2 are all that most deployments need.

## Before the first deployment {#naming-queues}

**Every instance of a service uses the same `queueName`, and no other service does.** The broker gives each message in a queue to one of its readers. If two services share a queue, each gets some of the other's messages, which it has [no handler for](/guide/recoverability#messages-with-no-handler), so they're retried and can end up dead-lettered.

**Give each service its own dead letter queue too**, with `deadLetterQueueName`. The default is one that every service shares, `dlq` on Amazon SQS and `dead-letter` on RabbitMQ, Azure Service Bus and Google Cloud Pub/Sub, so you can't alert on one service's failures, or replay them [with the broker's own tools](/guide/dead-letters#shared-queues). Postgres, Redis and NATS keep each queue's dead letters apart.

**Keep environments apart.** When staging and production share a broker, separate their topics or exchanges as well as their queues, or each receives the other's events. Use an AWS account, RabbitMQ virtual host, Service Bus namespace, Google Cloud project, Postgres schema, Redis `keyPrefix`, or NATS account or `prefix` for each. On Amazon SQS, Azure Service Bus and Google Cloud Pub/Sub, `resolveTopicName` can add a prefix instead.

## While both versions run

Old and new instances read the same queue until the rollout is done:

- **An old instance can receive a message that only the new version handles.** It puts the message back, for a new instance to take. That works for about 36 minutes with the default policy. A slower rollout, such as a canary release, [needs more attempts](/guide/recoverability#how-long-a-deployment-can-take).
- **Each version receives messages that the other sent**, and so do the services around it. [Changing a message](/guide/messages/changing-a-message) says which changes that's safe for, and in which order to deploy the others.
- **An old instance only runs the handlers that it has.** If the new version adds a second handler or a workflow for a message that the old one handles already, an old instance handles the message without it, and it's done. Don't rely on the new one until the rollout has finished.
- **They share workflows.** An old instance can handle the next message of a workflow that a new one started, so make a new field of its [state](/guide/workflows/state) optional.

## Rolling back

Run `bus provision` with the old version, then deploy it. If you had pruned, that subscribes its queue again, but messages that were published in between aren't delivered to it. That's the reason to prune last, once you're sure of the new version.

If you hadn't pruned, the queue still gets the messages that only the new version handles. The old version has no handler for them, so it retries them, and [dead-letters them](/guide/recoverability#messages-with-no-handler) with `HandlerNotRegistered`. Once the new version is back, [replay those](/guide/dead-letters). If it isn't coming back, [prune](/guide/pruning) with the old version, and delete them.

## Health checks

Point your platform's readiness probe at [`bus.health().ready`](/guide/health-checks), so that a rollout waits until the new instance receives messages. If it can't, because its queue is missing or it isn't allowed to read it, the rollout stops there and the old instances keep running.

`initialize()` rejects if the broker can't be reached or something [isn't provisioned](/guide/provisioning#checking-resources-at-startup), which ends the process, for the platform to start it again.

**Don't restart instances because the broker is down.** They recover by themselves, and a new one may not start until the broker is back. So `bus.health().live`, for a liveness probe, stays true in an outage. [Health checks](/guide/health-checks) has the probes of Kubernetes and Amazon ECS, and what to alert on.

## In containers

| Do                                                                       | Otherwise                                                                                                                              |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Start it with `node dist/index.js`, not `npm start`                      | npm can end without passing on the signal to stop, and messages are interrupted                                                        |
| Run it with an init process, such as `docker run --init`                 | A signal that arrives while it's loading is lost, and a second one does nothing                                                        |
| Give it at least 30 seconds to stop, and longer than its slowest handler | It's killed while it handles a message, which another instance then repeats                                                            |
| Call `withShutdownTimeout()` with 5 seconds less than that               | A handler that hangs, or a broker that doesn't answer, keeps it running until it's killed, and everything else it was doing is cut off |

[Shutting down cleanly](/getting-started/shutting-down#in-a-container) has the setting of each platform, and [Giving it a deadline](/getting-started/shutting-down#giving-it-a-deadline) what the bus does with that time. The [last page of the tutorial](/tutorial/containers) has a `Dockerfile` and a `compose.yaml` that do all of this, with a container that provisions first.

### On Kubernetes

Provision with a job, and wait for it before you apply the deployment. Its image needs `@node-ts/bus-cli`, so if that's a dev dependency, use the stage of your `Dockerfile` that builds the service:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: reservations-provision-1-4-0
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: provision
          image: registry.example.com/reservations-build:1.4.0
          command:
            [
              npx,
              bus,
              provision,
              dist/bus-configuration.js,
              --export,
              busConfiguration
            ]
          envFrom:
            # May create queues and tables
            - secretRef: { name: reservations-deploy }
```

```sh
kubectl apply -f provision.yaml
kubectl wait --for=condition=complete --timeout=120s job/reservations-provision-1-4-0
kubectl apply -f service.yaml
kubectl rollout status deployment/reservations
```

This is `service.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reservations
spec:
  replicas: 2
  selector:
    matchLabels: { app: reservations }
  template:
    metadata:
      labels: { app: reservations }
    spec:
      # Gives the pod an init process
      shareProcessNamespace: true
      # Longer than your slowest handler takes. The bus has withShutdownTimeout(55_000)
      terminationGracePeriodSeconds: 60
      containers:
        - name: reservations
          image: registry.example.com/reservations:1.4.0
          command: [node, dist/index.js]
          envFrom:
            - secretRef: { name: reservations }
          livenessProbe:
            httpGet: { path: /live, port: 8080 }
          readinessProbe:
            httpGet: { path: /ready, port: 8080 }
```

## On AWS Lambda

Provision before you update the function, as above. Lambda starts and stops the instances, so there's nothing to shut down or check. A function doesn't send [delayed messages](/guide/delayed-delivery#send-only-buses-and-lambda), or those of [schedules](/guide/recurring-messages), so it needs a scheduler that's always on if you use them. See [AWS Lambda (SQS)](/transports/sqs-lambda).

## See also

- [Health checks](/guide/health-checks)
- [Provisioning](/guide/provisioning), for what's created and the permissions it needs
- [Changing a message](/guide/messages/changing-a-message)
- [Monitoring and scaling](/guide/scaling-and-monitoring), for what to watch afterwards
- [Shutting down cleanly](/getting-started/shutting-down)
