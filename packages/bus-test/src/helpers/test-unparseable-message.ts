import { Command } from '@node-ts/bus-messages'

/**
 * The suite's serializer throws when it reads one, as a parser does for a body that isn't JSON
 */
export class TestUnparseableMessage extends Command {
  static NAME = '@node-ts/bus-test/test-unparseable-message'
  $name = TestUnparseableMessage.NAME
  $version = 0

  constructor(readonly id: string) {
    super()
  }
}
