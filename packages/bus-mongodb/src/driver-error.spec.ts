import {
  MongoErrorLabel,
  MongoServerError,
  MongoWriteConcernError
} from 'mongodb'
import {
  MongoServerError as MongoServerErrorOf7,
  MongoWriteConcernError as MongoWriteConcernErrorOf7
} from 'mongodb-7'
import {
  hasDriverErrorCode,
  hasDriverErrorLabel,
  isUnconfirmedWrite,
  writeRefusalOf
} from './driver-error'

const WRITE_CONFLICT_CODE = 112
const { TransientTransactionError, UnknownTransactionCommitResult } =
  MongoErrorLabel

const writeConflict = {
  message: 'Write conflict',
  code: WRITE_CONFLICT_CODE,
  errorLabels: [TransientTransactionError]
}

describe('driver-error', () => {
  describe.each([
    ["the persistence's copy of the driver", MongoServerError],
    ['another copy of the driver', MongoServerErrorOf7]
  ])('when an error is from %s', (_copy, ServerError) => {
    const error = new ServerError(writeConflict)

    it('should recognise its code', () => {
      expect(hasDriverErrorCode(error, WRITE_CONFLICT_CODE)).toEqual(true)
    })

    it('should not recognise another code', () => {
      expect(hasDriverErrorCode(error, 11000)).toEqual(false)
    })

    it('should recognise its label', () => {
      expect(hasDriverErrorLabel(error, TransientTransactionError)).toEqual(
        true
      )
    })

    it('should not recognise another label', () => {
      expect(
        hasDriverErrorLabel(error, UnknownTransactionCommitResult)
      ).toEqual(false)
    })
  })

  describe.each([
    ["the persistence's copy of the driver", MongoWriteConcernError],
    ['another copy of the driver', MongoWriteConcernErrorOf7]
  ])(
    'when a write was not confirmed in time, with %s',
    (_copy, WriteConcernError) => {
      const writeConcernError = {
        code: 50,
        errmsg: 'operation exceeded time limit'
      }

      it('should say so if it was made, and not that it was refused', () => {
        const error = new WriteConcernError({ ok: 1, n: 1, writeConcernError })
        expect(isUnconfirmedWrite(error)).toEqual(true)
        expect(writeRefusalOf(error)).toBeUndefined()
      })

      it('should give why it was refused if it was', () => {
        const refusal = { index: 0, code: 11000, keyPattern: { key: 1 } }
        const error = new WriteConcernError({
          ok: 1,
          n: 0,
          writeErrors: [refusal],
          writeConcernError
        })
        expect(isUnconfirmedWrite(error)).toEqual(false)
        expect(writeRefusalOf(error)).toEqual(refusal)
      })
    }
  )

  describe.each([
    [
      'an error of the application with the same code and labels',
      Object.assign(new Error('Write conflict'), writeConflict)
    ],
    [
      'an error of Node.js',
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
        errno: WRITE_CONFLICT_CODE
      })
    ],
    [
      'an error of Postgres',
      Object.assign(new Error('duplicate key value'), { code: '23505' })
    ],
    ['an object with the same code and labels', writeConflict],
    ['undefined', undefined],
    ['null', null]
  ])('when what was thrown is %s', (_kind, error) => {
    it('should not recognise its code', () => {
      const code = (error as { code?: number } | undefined | null)?.code
      expect(hasDriverErrorCode(error, code ?? WRITE_CONFLICT_CODE)).toEqual(
        false
      )
    })

    it('should not say that a write was refused or not confirmed', () => {
      expect(writeRefusalOf(error)).toBeUndefined()
      expect(isUnconfirmedWrite(error)).toEqual(false)
    })

    it('should not recognise its labels', () => {
      expect(hasDriverErrorLabel(error, TransientTransactionError)).toEqual(
        false
      )
    })
  })
})
