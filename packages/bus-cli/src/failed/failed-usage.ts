export const FAILED_USAGE = `Usage: bus failed list <module> --source <source> [options]
       bus failed replay <module> --source stored (--id <id>... | --name <name> | --all) [options]
       bus failed replay <module> --source dead-letters (--id <id>... | --all | [--name <name>] [--failed-after <time>]
                                                         [--failed-before <time>]) [options]
       bus failed remove <module> --source <source> --id <id>... [options]

Lists the messages a service failed to send or to handle, and replays or removes them. It builds the bus a module
exports, but never initializes or starts it.

Sources:
  stored        Messages sent with deliverAfter or deliverAt, or in the transactional outbox, that the transport refused as
                often as withDelayedDelivery({ parkAfterRefusals }) allows. They're parked in the bus' persistence. A replay
                makes them due again, and a started bus then sends them within about a second. A workflow whose timeout is
                removed never gets it
  dead-letters  Messages the service received and couldn't handle, in the dead letter queue of its transport. A replay puts
                them back in the service's own queue, for a started service to handle. Those of other services in the same
                queue are only counted. On RabbitMQ and SQS, nobody else sees the dead letters while this looks

  list    Prints each message with its last error. Its body, attributes and address are never printed
  replay  Tries messages again, once what the error says is fixed
  remove  Deletes messages for good

The module's default export, or the one named by --export, is loaded as for \`bus provision\`: a bus
configuration, a bus that's built but not initialized, or a function that returns one.

Options:
      --source <source>  Where the messages are, which is required: stored or dead-letters
      --export <name>    The export to use (default: default)
      --id <id>          Only the message with this id. Repeat it for more. For dead letters it can be a messageId that
                         only one has
      --name <name>      Only messages with this $name (list and replay)
      --failed-after <time>, --failed-before <time>
                         Only dead letters that failed from, or before, this date or time (list and replay). A time has a
                         zone, such as 2026-01-31T09:30:00Z
      --all              Replay messages of any name (replay)
      --limit <number>   The most messages to list or replay (default: 100). Replaying takes 100 at most if they're stored,
                         and 1000 if they're dead letters. Check that they succeed before you replay more. It can't be used
                         with --id to replay
      --dry-run          Only print the messages that would be changed (replay and remove)
      --check            Exit with 3 if any message is found, to use in monitoring (list)
      --errors           Have the JSON include the text of dead letters' errors, which can quote what's in a message
      --json             Print a JSON report. Its fields are in the docs:
                         https://node-ts.github.io/bus/guide/delayed-delivery#parked-messages for stored messages, and
                         https://node-ts.github.io/bus/guide/dead-letters#json for dead letters
  -h, --help             Show this help

Exit codes: 0 on success, 1 if the module can't be loaded, or the command fails or is stopped part way, 2 for invalid
options, and 3 with --check when any message is found. For dead letters, it's also 1 if there may be some that couldn't be
seen, such as because someone else is looking at them. Run it again later then.`
