import { findTransactionStatement } from './find-transaction-statement'

describe('findTransactionStatement', () => {
  describe('when a query begins or ends a transaction', () => {
    it.each([
      ['begin', 'begin'],
      ['BEGIN ISOLATION LEVEL SERIALIZABLE', 'begin'],
      ['start transaction read only', 'start transaction'],
      ['start /* a */ transaction', 'start transaction'],
      ['commit;', 'commit'],
      ['Commit and chain', 'commit'],
      ["commit prepared 'a'", 'commit'],
      ['end', 'end'],
      ['end transaction', 'end'],
      ['rollback', 'rollback'],
      ['rollback work', 'rollback'],
      ['rollback transaction and no chain', 'rollback'],
      ['abort', 'abort'],
      ["prepare transaction 'a'", 'prepare transaction'],
      [' \n\tcommit', 'commit'],
      ['-- traced\ncommit', 'commit'],
      ['-- traced\r-- twice\rcommit', 'commit'],
      ['/* traced */ commit', 'commit'],
      ['/*/ */ commit', 'commit'],
      ['commit/**/', 'commit'],
      ['select 1; commit', 'commit'],
      [';;commit', 'commit'],
      ['commit; begin', 'commit'],
      ["select 'it''s'; commit", 'commit'],
      ['select "a""b"; commit', 'commit'],
      ['select $$ ; $$; commit', 'commit'],
      ['select $a$ $$ $b$ $a$; commit', 'commit'],
      ['select a$b$ from c; commit', 'commit'],
      ['select $1; commit', 'commit']
    ])('should find it in %j', (sql, command) => {
      expect(findTransactionStatement(sql).found).toEqual(command)
    })
  })

  describe('when a query does neither', () => {
    it.each([
      '',
      'savepoint a',
      'release savepoint a',
      'rollback to a',
      'rollback to savepoint a',
      'ROLLBACK WORK TO a',
      'rollback transaction to savepoint a',
      'prepare a as select 1',
      'prepare transaction as select 1',
      'prepare transaction (int) as select $1',
      'select 1 as begin',
      'select 1 as commit; select 2 as rollback',
      'select case when true then 1\nend',
      'select "commit", "start transaction" from "end"',
      'select ";"; select 1; -- ; commit',
      '-- commit',
      '-- ;\n-- commit',
      '/* commit */ select 1',
      "insert into notes values ('commit')",
      "insert into notes values ('; commit')",
      "insert into notes values ('it''s; commit')",
      'insert into notes values ($$; commit$$)',
      'insert into notes values ($a$ $$; commit $a$)',
      'insert into notes values ($é$ $$; commit $é$)',
      'do $$ begin perform 1; end $$',
      'do $body$ begin perform 1; commit; end $body$',
      'update commit set rollback = 1',
      'begins',
      'start_replication',
      'commit_order()'
    ])('should find nothing in %j', sql => {
      expect(findTransactionStatement(sql)).toEqual({ isUnclear: false })
    })
  })

  describe('when not all of a query can be read', () => {
    it.each([
      undefined,
      '/* ; /* a */ commit */ select 1',
      "insert into notes values (E'it\\'s; commit')",
      "insert into notes values (e'\\\\\\'; commit')",
      'create function f() returns int begin atomic select 1; end',
      'create function f() returns int begin /* a */ atomic select 1; end;',
      // Without standard_conforming_strings, these are strings
      "insert into notes values ('it\\'; commit')",
      "insert into notes values ('it\\\\\\'; commit')",
      // So these are left for the bus to find once they ran
      "select '\\'; commit",
      '/* a /* nested */ comment */ commit'
    ])('should find nothing in %j, and say so', sql => {
      expect(findTransactionStatement(sql)).toEqual({ isUnclear: true })
    })
  })

  describe('when a query is long', () => {
    const length = 20_000_000

    it.each([
      ['a string', `select '${'a'.repeat(length)}'; commit`],
      ['a string of quotes', `select '${"''".repeat(length / 2)}'; commit`],
      ['spaces', `select 1;${' '.repeat(length)}commit`],
      ['a comment', `/*${'* '.repeat(length / 2)}*/ commit`],
      ['a function body', `do $$${'$ '.repeat(length / 2)}$$; commit`],
      ['a name', `select "${'a'.repeat(length)}"; commit`]
    ])('should read past %s', (_, sql) => {
      expect(findTransactionStatement(sql).found).toEqual('commit')
    })
  })
})
