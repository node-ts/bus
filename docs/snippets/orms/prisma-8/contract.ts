import {
  defineContract,
  postgres16,
  postgresDriver
} from '@prisma/orm-postgres/contract-builder'

export const contract = defineContract(
  {
    requiredCapabilities: [...postgres16, ...postgresDriver],
    naming: { columns: 'snake_case' }
  },
  ({ field, model, type }) => ({
    models: {
      Shipment: model('Shipment', {
        fields: {
          itemId: field.column(type.String()).id(),
          customerId: field.column(type.String())
        }
      }).sql({ table: 'shipments' })
    }
  })
)
