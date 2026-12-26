import { Command } from '@node-ts/bus-messages'

/**
 * A command whose `$name` isn't its static `NAME`, which the bus refuses to send
 */
export class TestMismatchedCommand extends Command {
  static NAME = '@node-ts/bus-core/test-mismatched-command'
  $name = '@node-ts/bus-core/test-mismatched-comand'
  $version = 0
}
