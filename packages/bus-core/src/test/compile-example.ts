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

/**
 * Compiles an example with the repo's compiler options, as `tsc` does, to check the text of the compiler's errors
 * @param directory where the example's relative imports start from
 * @param code the example, with `>>>` where an error is expected
 * @param overrides compiler options to change
 * @returns the text of each error, and whether it's where `>>>` was
 */
export const compileExample = (
  directory: string,
  code: string,
  overrides: CompilerOptions = {}
): { text: string; isAtMarker: boolean }[] => {
  const example = join(directory, 'example.ts')
  const marker = code.indexOf('>>>')
  const source = code.replace('>>>', '')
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
  host.fileExists = path => path === example || fileExists(path)
  host.getSourceFile = (path, languageVersion, ...rest) =>
    path === example
      ? createSourceFile(path, source, languageVersion, true)
      : getSourceFile(path, languageVersion, ...rest)
  const program = createProgram([example], options, host)
  return getPreEmitDiagnostics(program, program.getSourceFile(example)).map(
    ({ messageText, start }) => ({
      text: flattenDiagnosticMessageText(messageText, '\n'),
      isAtMarker: start === marker
    })
  )
}
