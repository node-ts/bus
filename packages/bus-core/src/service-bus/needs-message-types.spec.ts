import { join } from 'node:path'
import {
  CompilerOptions,
  createCompilerHost,
  createProgram,
  createSourceFile,
  flattenDiagnosticMessageText,
  getPreEmitDiagnostics,
  parseJsonConfigFileContent,
  readConfigFile,
  sys
} from 'typescript'

const ROOT = join(__dirname, '../../../..')
const EXAMPLE = join(__dirname, 'example.ts')

const DECLARATIONS = `
import { Command, defineEvent } from '@node-ts/bus-messages'
import { Bus, defineWorkflow, FunctionWorkflow, Handler, handlerFor, HandlerFor, WorkflowState } from '../index'
import { Message } from '@node-ts/bus-messages'

class ReserveRoom extends Command {
  static NAME = 'reserve-room'
  $name = ReserveRoom.NAME
  $version = 0
  constructor(readonly roomId: string, readonly checkIn: Date) { super() }
}
class ReserveRoomHandler implements Handler<ReserveRoom> {
  get messageType() { return ReserveRoom }
  handle(command: ReserveRoom) { return command.checkIn }
}
class ReservationState extends WorkflowState {
  $name = 'reservation'
  prices?: { amount: bigint }[]
}
const reserveRoom = handlerFor(ReserveRoom, command => command.checkIn)
const widened: HandlerFor<Message, () => void> = handlerFor(ReserveRoom, () => undefined)
`

/**
 * Compiles an example with the repo's compiler options, as `tsc` does
 * @param example the code after the declarations above, with `>>>` where an error is expected
 * @param overrides compiler options to change
 * @returns the text of each error, and whether it's where `>>>` was
 */
const compile = (
  example: string,
  overrides: CompilerOptions = {}
): { text: string; isAtMarker: boolean }[] => {
  const marked = `${DECLARATIONS}${example}`
  const marker = marked.indexOf('>>>')
  const source = marked.replace('>>>', '')
  const { config } = readConfigFile(join(ROOT, 'tsconfig.test.json'), path =>
    sys.readFile(path)
  )
  const options: CompilerOptions = {
    ...parseJsonConfigFileContent(config, sys, ROOT).options,
    noEmit: true,
    rootDir: ROOT,
    ...overrides
  }
  const host = createCompilerHost(options)
  const { fileExists, getSourceFile } = host
  host.fileExists = path => path === EXAMPLE || fileExists(path)
  host.getSourceFile = (path, languageVersion, ...rest) =>
    path === EXAMPLE
      ? createSourceFile(path, source, languageVersion, true)
      : getSourceFile(path, languageVersion, ...rest)
  const program = createProgram([EXAMPLE], options, host)
  return getPreEmitDiagnostics(program, program.getSourceFile(EXAMPLE)).map(
    ({ messageText, start }) => ({
      text: flattenDiagnosticMessageText(messageText, '\n'),
      isAtMarker: start === marker
    })
  )
}

const UNKNOWN =
  "Can't tell which message this handles. Declare a function handler with handlerFor(Message, handler), and don't widen the type of a handler or workflow"
const FIX =
  "JSON can't restore these fields. Call withMessageTypes() with generated message types first, or use JSON types such as an ISO string"

describe('NeedsMessageTypes', () => {
  // Each compiles bus-core's source
  jest.setTimeout(60_000)

  it.each([
    [
      'a function handler',
      'Bus.configure().withHandler(>>>reserveRoom)',
      ['checkIn (Date)']
    ],
    [
      'a class handler, among others',
      'Bus.configure().withHandler(handlerFor(class extends Command { static NAME = "a"; $name = "a"; $version = 0; id = "" }, () => 1), >>>ReserveRoomHandler)',
      ['checkIn (Date)']
    ],
    [
      'a workflow',
      'Bus.configure().withWorkflow(>>>defineWorkflow(ReservationState).startedBy(ReserveRoom, () => undefined))',
      ['checkIn (Date)', 'state.prices[].amount (bigint)']
    ],
    [
      'a custom handler',
      'Bus.configure().withCustomHandler(>>>(event: { tags: Set<string> }) => event.tags, { resolveWith: () => true })',
      ['tags (Set)']
    ]
  ])(
    'should report %s where it is registered, naming the fields and the fix',
    (_, example, fields) => {
      const errors = compile(example)
      expect(errors).toHaveLength(1)
      expect(errors[0].text).toContain(`"${FIX}": `)
      fields.forEach(field => expect(errors[0].text).toContain(`"${field}"`))
      expect(errors[0].isAtMarker).toEqual(true)
    }
  )

  it.each([
    [
      'a handler whose type was widened',
      'Bus.configure().withHandler(>>>widened)'
    ],
    [
      'a function without its message',
      'Bus.configure().withHandler(>>>async (command: ReserveRoom) => undefined)'
    ],
    [
      'a workflow whose type was widened',
      'declare const workflow: FunctionWorkflow<{ $name: string } & WorkflowState>; Bus.configure().withWorkflow(>>>workflow)'
    ]
  ])('should report %s as unknown, naming handlerFor', (_, example) => {
    const errors = compile(example)
    expect(errors).toHaveLength(1)
    expect(errors[0].text).toContain(
      `"${UNKNOWN}": "its type isn't known here (keep the exact type)"`
    )
    expect(errors[0].text).not.toContain(FIX)
    expect(errors[0].isAtMarker).toEqual(true)
  })

  it('should tell a null field from a method without strictNullChecks', () => {
    expect(
      compile(
        `
        const failed = handlerFor(defineEvent('failed')<{ result: { id: string; error: null; code: undefined } }>(), () => 1)
        Bus.configure().withHandler(failed)
        Bus.configure().withHandler(>>>reserveRoom)
        `,
        { strictNullChecks: false }
      )
    ).toEqual([
      { text: expect.stringContaining('"checkIn (Date)"'), isAtMarker: true }
    ])
  })

  it('should report nothing once message types are given', () => {
    expect(
      compile(
        'Bus.configure().withMessageTypes().withHandler(reserveRoom, ReserveRoomHandler, widened)'
      )
    ).toEqual([])
  })
})

describe('Message', () => {
  // Each compiles bus-core's source
  jest.setTimeout(60_000)

  const PLACE = `
    export class Place extends Command {
      static NAME = 'place'
      $name = Place.NAME
      $version = 0
      id = ''
    }
  `

  it.each([
    ['a spread message to be exported', 'export const x = { ...new Place() }'],
    [
      'a mixin to be exported',
      `
      export const withTenant = <TBase extends new (...args: any[]) => Place>(Base: TBase) =>
        class extends Base { tenant = '' }
      export class TenantPlace extends withTenant(Place) {}
      `
    ],
    [
      'a class factory to be exported',
      `
      export const messageNamed = (name: string) =>
        class extends Command { $name = name; $version = 0 }
      `
    ],
    [
      'a handler that returns a spread message to be exported',
      'export const handler = handlerFor(Place, async p => ({ ...p }))'
    ],
    [
      'a record with a value for each field',
      "export const labels: Record<keyof Place, string> = { $name: '', $version: '', id: '' }"
    ],
    [
      'every field to be required',
      'export const required: Required<Place> = new Place()'
    ],
    [
      'the key of a field to be a string',
      'export const toName = (key: string) => { const s: string = key as keyof Place; return s }'
    ]
  ])('should allow %s', (_, example) => {
    expect(compile(`${PLACE}${example}`, { declaration: true })).toEqual([])
  })
})

describe('WorkflowState', () => {
  // Each compiles bus-core's source
  jest.setTimeout(60_000)

  it.each([
    [
      'a class expression that extends it to be exported',
      "export const S = class extends WorkflowState { readonly $name = 's' }"
    ]
  ])('should allow %s', (_, example) => {
    expect(compile(example, { declaration: true })).toEqual([])
  })
})
