import { findTransactionControl } from './transaction-control'

describe('findTransactionControl', () => {
  it.each([
    ['begin', 'begin'],
    ['BEGIN ISOLATION LEVEL SERIALIZABLE', 'begin'],
    ['start  transaction read only', 'start transaction'],
    ['START\nTRANSACTION', 'start transaction'],
    ['commit;', 'commit'],
    ['COMMIT AND CHAIN', 'commit'],
    ['end', 'end'],
    ['abort', 'abort'],
    ['rollback', 'rollback'],
    ['ROLLBACK WORK', 'rollback'],
    ["prepare transaction 'id'", 'prepare transaction'],
    ['  -- a comment\n/* and\nanother */ commit', 'commit']
  ])('should find the statement in %j', (text, expected) => {
    expect(findTransactionControl(text)).toEqual(expected)
    expect(findTransactionControl({ text, values: [] })).toEqual(expected)
  })

  it.each([
    'select 1',
    'savepoint a',
    'release savepoint a',
    'rollback to a',
    'ROLLBACK TO SAVEPOINT a',
    'rollback work to savepoint a',
    'rollback transaction to a',
    'prepare plan as select 1',
    'begin_shift',
    "insert into notes (text) values ('commit')",
    '-- commit\nselect 1',
    '/* commit */ select 1',
    ''
  ])('should find none in %j', text => {
    expect(findTransactionControl(text)).toBeUndefined()
  })

  it.each([undefined, null, {}, { text: 1 }])(
    'should find none in a query without a text, such as %j',
    query => {
      expect(findTransactionControl(query)).toBeUndefined()
    }
  )
})
