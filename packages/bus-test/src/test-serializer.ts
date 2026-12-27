import { ClassConstructor, JsonSerializer } from '@node-ts/bus-core'
import { MessageTypes } from '@node-ts/bus-messages'
import { TestUnparseableMessage } from './helpers'

/**
 * The serializer of the bus in `transportTests`, which fails to read a `TestUnparseableMessage`
 */
export class TestSerializer extends JsonSerializer {
  deserialize<T extends object>(
    serialized: string,
    classType: ClassConstructor<T>,
    messageTypes?: MessageTypes
  ): T {
    if ((classType as unknown) === TestUnparseableMessage) {
      throw new SyntaxError('The body of the message cannot be parsed')
    }
    return super.deserialize(serialized, classType, messageTypes)
  }
}
