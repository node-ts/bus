import { Injectable } from '@nestjs/common'

/**
 * Stands in for the application's own service, which the README doesn't show
 */
@Injectable()
export class PaymentGateway {
  async charge(_creditCardToken: string, _amount: number): Promise<void> {}
}
