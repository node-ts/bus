import { HandlerNotRegistered } from './handler-not-registered'

describe('HandlerNotRegistered', () => {
  describe('when the message has a name', () => {
    const sut = new HandlerNotRegistered('@node-ts/bus-core/test-command')

    it('should name it in the message', () => {
      expect(sut.message).toEqual(
        'No handler is registered for message @node-ts/bus-core/test-command'
      )
      expect(sut.messageName).toEqual('@node-ts/bus-core/test-command')
    })
  })

  describe('when the message has no name', () => {
    const sut = new HandlerNotRegistered(undefined)

    it('should say so in the message', () => {
      expect(sut.message).toEqual(
        'No handler is registered for a message that has no $name'
      )
      expect(sut.messageName).toBeUndefined()
    })
  })
})
