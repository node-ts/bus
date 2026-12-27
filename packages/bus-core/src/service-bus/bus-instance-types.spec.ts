import { Mock, Times } from 'typemoq'
import { Bus, BusInstance } from '../index'

// @ts-expect-error a bus can't be extended, since its constructor is private
class ExtendedBus extends BusInstance {}

// @ts-expect-error the constructor's parameters can't be read from the public types
type BusInstanceParameters = ConstructorParameters<typeof BusInstance>

describe('BusInstance types', () => {
  describe('when a bus is constructed or extended without Bus.configure()', () => {
    it('should not compile it', () => {
      // @ts-expect-error the constructor is private
      expect(() => new BusInstance()).toThrow()
      // @ts-expect-error and so is the one a subclass inherits
      expect(() => new ExtendedBus()).toThrow()
      const parameters: BusInstanceParameters | undefined = undefined
      expect(parameters).toBeUndefined()
    })
  })

  describe('when BusInstance is used as a type', () => {
    it('should name what build() returns', async () => {
      const sut: BusInstance = Bus.configure().build()
      expect(sut).toBeInstanceOf(BusInstance)
      await sut.dispose()
    })

    it('should be mockable', async () => {
      const sut = Mock.ofType<BusInstance>()
      await sut.object.start()
      sut.verify(async b => b.start(), Times.once())
    })

    it('should type its prototype', () => {
      const sut: BusInstance = Object.create(BusInstance.prototype)
      const send: BusInstance['send'] = BusInstance.prototype.send
      expect(sut.send).toBe(send)
    })
  })
})
