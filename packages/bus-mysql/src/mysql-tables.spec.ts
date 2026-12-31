import { isVersionSupported } from './mysql-tables'
import { resolveLookupColumn, resolveTableName } from './mysql-workflow-state'

describe('mysql-tables', () => {
  describe('when a version is checked', () => {
    it.each([
      ['8.0.1', true],
      ['8.4.13', true],
      ['9.7.0', true],
      ['26.10.0', true],
      ['10.6.0-MariaDB', true],
      ['10.11.20-MariaDB-ubu2204', true],
      ['13.1.2-MariaDB-log', true],
      ['8.0.mysql_aurora.3.08.0', true],
      ['8.0.11-TiDB-v8.5.0', true],
      ['unknown', true],
      ['5.7.44', false],
      ['8.0.0-dmr', false],
      ['10.5.29-MariaDB', false],
      ['5.5.5-10.3.39-MariaDB', false]
    ])('should say of %s that it is supported: %s', (version, expected) => {
      expect(isVersionSupported(version)).toEqual(expected)
    })
  })

  describe('when a table is named after a workflow state', () => {
    it.each([
      ['@my-app/order-state', 'bus_workflow_my_app_order_state'],
      ['OrderState', 'bus_workflow_orderstate'],
      ['bus_schedules', 'bus_workflow_bus_schedules']
    ])('should name that of %s %s', (name, expected) => {
      expect(resolveTableName(name)).toEqual(expected)
    })

    it.each(['订单', '发货', `${'x'.repeat(80)}a`, `${'x'.repeat(80)}b`])(
      'should give %s a name of its own that MySQL allows',
      name => {
        expect(resolveTableName(name)).toMatch(/^bus_workflow_x*_[0-9a-f]{12}$/)
        expect(resolveTableName(name).length).toBeLessThanOrEqual(64)
      }
    )

    it('should not give two states the same one because their names were changed', () => {
      expect(resolveTableName('订单')).not.toEqual(resolveTableName('发货'))
    })
  })

  describe('when a column is named after a field', () => {
    it('should tell names apart that only differ in case, which MySQL ignores', () => {
      const names = ['orderId', 'orderID', '订单', 'x'.repeat(80)].map(field =>
        resolveLookupColumn(field).name.toLowerCase()
      )
      expect(new Set(names).size).toEqual(names.length)
      expect(names[0]).toMatch(/^lookup_orderid_[0-9a-f]{12}$/)
      expect(Math.max(...names.map(({ length }) => length))).toEqual(64)
    })
  })
})
