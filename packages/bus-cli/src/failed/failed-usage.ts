export const FAILED_USAGE = `Usage: bus failed list <module> --source stored [options]
       bus failed replay <module> --source stored (--id <id>... | --name <name> | --all) [options]
       bus failed remove <module> --source stored --id <id>... [options]

Lists the messages a bus stopped trying to send, and replays or removes them. It builds the bus a module exports and
connects to its persistence. It never initializes or starts the bus, or connects its transport.

A stored message is one sent with deliverAfter or deliverAt, or in the transactional outbox. It's parked once the
transport has refused it as often as withDelayedDelivery({ parkAfterRefusals }) allows. It's kept, but not sent.

  list    Prints each parked message with its last error. Its body, attributes and address are never printed
  replay  Makes parked messages due again, once what the error says is fixed. A started bus that sends stored messages
          then sends them, within about a second. One that's refused again is parked again later
  remove  Deletes parked messages without sending them, 100 at most. A workflow whose timeout is removed never gets it

The module's default export, or the one named by --export, is loaded as for \`bus provision\`: a bus
configuration, a bus that's built but not initialized, or a function that returns one.

Options:
      --source <source>  Where the messages are. It's required, and has to be stored: those in the bus' persistence
      --export <name>    The export to use (default: default)
      --id <id>          Only the message with this id. Repeat it for more
      --name <name>      Only messages with this $name (list and replay)
      --all              Replay parked messages of any name (replay)
      --limit <number>   The most messages to list or replay (default: 100). Replaying takes 100 at most, so that messages
                         that still can't be sent don't hold up the others: check that they're sent before the next 100.
                         It can't be used with --id to replay
      --dry-run          Only print the messages that would be changed (replay and remove)
      --check            Exit with 3 if any message is found, to use in monitoring (list)
      --json             Print a JSON report (see https://node-ts.github.io/bus/guide/delayed-delivery#parked-messages)
  -h, --help             Show this help

Exit codes: 0 on success, 1 if the module can't be loaded or the command fails, 2 for invalid options, and 3 with
--check when any message is found.`
