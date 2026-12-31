import {
  Bus,
  BusConfigurationWithMessageTypes,
  ClassConstructor,
  JsonSerializer,
  Serializer
} from '@node-ts/bus-core'
import { MessageTypes } from '@node-ts/bus-messages'
import { creditCardChargedHandler } from './handlers/credit-card-charged-handler.js'
import { messageTypes } from './message-types.generated.js'
import { CreditCardCharged } from './messages/index.js'

// #region problem
const charged = CreditCardCharged({
  creditCardToken: 'tok_visa',
  amount: 1200,
  chargedAt: new Date()
})
const received = JSON.parse(JSON.stringify(charged))

// Without message types, `chargedAt` arrives as a string
console.log(typeof received.chargedAt) // 'string'
// #endregion problem

// #region steps
const configuration = Bus.configure().withMessageTypes(messageTypes)
configuration.withHandler(creditCardChargedHandler)
// #endregion steps

// #region helper
const registerPayments = (configuration: BusConfigurationWithMessageTypes) =>
  configuration.withHandler(creditCardChargedHandler)

registerPayments(Bus.configure().withMessageTypes(messageTypes))
// #endregion helper

// #region custom
/**
 * Writes messages as JSON, like the default serializer. A starting point for
 * a serializer that, say, encrypts some fields.
 */
export class CustomSerializer implements Serializer {
  private readonly json = new JsonSerializer()

  serialize<T extends object>(obj: T): string {
    return this.json.serialize(obj)
  }

  deserialize<T extends object>(
    val: string,
    classType: ClassConstructor<T>,
    // The message types of the bus that's reading the message
    messageTypes?: MessageTypes
  ): T {
    return this.json.deserialize(val, classType, messageTypes)
  }

  toPlain<T extends object>(obj: T): object {
    return this.json.toPlain(obj)
  }

  toClass<T extends object>(
    obj: object,
    classConstructor: ClassConstructor<T>,
    messageTypes?: MessageTypes
  ): T {
    return this.json.toClass(obj, classConstructor, messageTypes)
  }
}

Bus.configure()
  .withMessageTypes(messageTypes)
  .withSerializer(new CustomSerializer())
// #endregion custom
