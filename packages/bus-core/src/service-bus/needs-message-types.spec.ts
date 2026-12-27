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
import { Command } from '@node-ts/bus-messages'
import { Bus, defineWorkflow, Handler, handlerFor, HandlerFor, WorkflowState } from '../index'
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
 * @returns the text of each error, and whether it's where `>>>` was
 */
const compile = (example: string): { text: string; isAtMarker: boolean }[] => {
  const marked = `${DECLARATIONS}${example}`
  const marker = marked.indexOf('>>>')
  const source = marked.replace('>>>', '')
  const { config } = readConfigFile(join(ROOT, 'tsconfig.test.json'), path =>
    sys.readFile(path)
  )
  const options: CompilerOptions = {
    ...parseJsonConfigFileContent(config, sys, ROOT).options,
    noEmit: true,
    rootDir: ROOT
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
    ],
    [
      'a handler whose type was widened',
      'Bus.configure().withHandler(>>>widened)',
      ["its type isn't known here (keep the exact type)"]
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

  it('should report nothing once message types are given', () => {
    expect(
      compile(
        'Bus.configure().withMessageTypes().withHandler(reserveRoom, ReserveRoomHandler, widened)'
      )
    ).toEqual([])
  })
})
