import { ReturnAddressInvalid } from './return-address-invalid'

describe('ReturnAddressInvalid', () => {
  describe('when it is created', () => {
    const sut = new ReturnAddressInvalid('MyTransport', 'Use a queue name.')

    it('should name the transport', () => {
      expect(sut.transportName).toEqual('MyTransport')
      expect(sut.message).toContain('MyTransport')
    })

    it('should have the help of the transport', () => {
      expect(sut.help).toEqual('Use a queue name.')
    })

    it('should be an instance of its class', () => {
      expect(sut).toBeInstanceOf(ReturnAddressInvalid)
    })
  })
})
