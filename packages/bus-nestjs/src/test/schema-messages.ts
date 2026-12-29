import { Inject, Injectable } from '@nestjs/common'
import { Handler, handlerFor } from '@node-ts/bus-core'
import { defineCommand, MessageOf, StandardSchema } from '@node-ts/bus-messages'
import { BusHandler } from '../bus-handler'
import { Recorder } from './recorder'

/**
 * Turns an ISO string into a Date, as a schema of a validation library does
 */
const schema: StandardSchema<{ dueAt: string }, { dueAt: Date }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: value => {
      const dueAt = new Date((value as { dueAt: string }).dueAt)
      return isNaN(dueAt.getTime())
        ? { issues: [{ message: 'Invalid date', path: ['dueAt'] }] }
        : { value: { dueAt } }
    }
  }
}

/**
 * A command declared with a schema, whose handlers get a Date without generated message types
 */
export const SendInvoice = defineCommand('@node-ts/bus-nestjs/send-invoice')(
  schema
)
export type SendInvoice = MessageOf<typeof SendInvoice>

export class SendInvoiceHandler implements Handler<SendInvoice> {
  constructor(private readonly recorder: Recorder) {}

  get messageType() {
    return SendInvoice
  }

  async handle(command: SendInvoice): Promise<void> {
    this.recorder.record({
      by: SendInvoiceHandler.name,
      message: command,
      detail: command.dueAt.toISOString()
    })
  }
}
Injectable()(SendInvoiceHandler)
Inject(Recorder)(SendInvoiceHandler, undefined, 0)
BusHandler()(SendInvoiceHandler)

export const sendInvoiceAuditHandler = (recorder: Recorder) =>
  handlerFor(SendInvoice, async command =>
    recorder.record({
      by: 'sendInvoiceAuditHandler',
      message: command,
      detail: command.dueAt.toISOString()
    })
  )
