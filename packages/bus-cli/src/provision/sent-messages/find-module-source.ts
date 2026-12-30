import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type * as TS from 'typescript'
import {
  LoadedTypeScript,
  loadTypeScript,
  Project,
  readProject
} from '../../type-script'

/**
 * The names of files with TypeScript source
 */
export const TYPE_SCRIPT_FILE = /(?<!\.d)\.[mc]?tsx?$/

/**
 * The TypeScript source of a module, and the project it belongs to
 */
export interface ModuleSource {
  typeScript: LoadedTypeScript
  project: Project
  fileName: string
}

/**
 * Whether a module could have TypeScript source here. It's quick, and doesn't load the compiler, so nothing more is done
 * where there's only compiled code, as in most images.
 * @param modulePath the absolute path of the module
 */
export const mayHaveSource = (modulePath: string): boolean => {
  if (!existsSync(modulePath)) {
    return false
  }
  const module = realpathSync(modulePath)
  return (
    TYPE_SCRIPT_FILE.test(module) ||
    existsSync(`${module}.map`) ||
    configFilesAbove(module).next().value !== undefined
  )
}

/**
 * Finds the TypeScript source of a module, which may be the JavaScript it's compiled to, and the tsconfig it's compiled
 * with. That's one in the module's folder or the nearest one above it, or a project it references, that includes the
 * module or writes it. A source map with a single source is followed too, for compilers that don't use the tsconfig's
 * `outDir`.
 * @param modulePath the absolute path of the module
 * @param onProblem told why a tsconfig that was looked in couldn't be read
 * @returns `undefined` when there's no such source, as in an image that only has the compiled code
 */
export const findModuleSource = (
  modulePath: string,
  onProblem: (problem: string) => void
): ModuleSource | undefined => {
  if (!existsSync(modulePath)) {
    return undefined
  }
  const module = realpathSync(modulePath)
  // The first is as good as any for TypeScript that no tsconfig includes, such as a script that Node.js runs itself
  let nearest: ModuleSource | undefined
  let typeScript: LoadedTypeScript | undefined
  let hasProblem = false
  for (const configFile of configFilesAbove(module)) {
    typeScript ??= loadTypeScript(dirname(module))
    const projects = readProjects(typeScript, configFile, problem => {
      hasProblem = true
      onProblem(problem)
    })
    for (const project of projects) {
      const fileName = findSource(typeScript.ts, project.parsed, module)
      if (fileName) {
        return { typeScript, project, fileName }
      }
      nearest ??= { typeScript, project, fileName: module }
    }
  }
  if (TYPE_SCRIPT_FILE.test(module)) {
    // With a tsconfig that can't be read, its options could change what the code means
    return (
      nearest ??
      (hasProblem
        ? undefined
        : withoutProject(typeScript ?? loadTypeScript(dirname(module)), module))
    )
  }
  const mapped = readMappedSource(module)
  return mapped === undefined ? undefined : findModuleSource(mapped, onProblem)
}

/**
 * TypeScript without a tsconfig, which is read the way Node.js runs it
 */
const withoutProject = (
  typeScript: LoadedTypeScript,
  module: string
): ModuleSource => {
  const { ts } = typeScript
  const options: TS.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    strict: true,
    noEmit: true
  }
  return {
    typeScript,
    project: { parsed: { fileNames: [module], options, errors: [] }, options },
    fileName: module
  }
}

/**
 * The tsconfigs in a file's folder, then in each one above it, up to the root of its repository
 */
function* configFilesAbove(fileName: string): Generator<string> {
  for (const directory of parentsOf(fileName)) {
    yield* findConfigFiles(directory)
    if (existsSync(join(directory, '.git'))) {
      return
    }
  }
}

/**
 * The folder of a file, then each one above it
 */
function* parentsOf(fileName: string): Generator<string> {
  for (let directory = dirname(fileName); ; directory = dirname(directory)) {
    yield directory
    if (dirname(directory) === directory) {
      return
    }
  }
}

/**
 * `tsconfig.json`, then others beside it, such as `tsconfig.build.json`
 */
const findConfigFiles = (directory: string): string[] =>
  globSync(['tsconfig.json', 'tsconfig.*.json'], { cwd: directory })
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .map(fileName => join(directory, fileName))

/**
 * Reads a project and every project it references. Those that can't be read, such as for lack of the files they include,
 * are left out, and `onProblem` is told why.
 */
function* readProjects(
  typeScript: LoadedTypeScript,
  configFile: string,
  onProblem: (problem: string) => void,
  seen = new Set<string>()
): Generator<Project> {
  if (seen.has(configFile)) {
    return
  }
  seen.add(configFile)
  const project = readProject(typeScript, configFile)
  if ('problems' in project) {
    onProblem(`${configFile} can't be read: ${project.problems.join('. ')}`)
    return
  }
  yield project
  for (const reference of project.parsed.projectReferences ?? []) {
    yield* readProjects(
      typeScript,
      resolve(typeScript.ts.resolveProjectReferencePath(reference)),
      onProblem,
      seen
    )
  }
}

/**
 * The file of a project that a module is, or is compiled from
 */
const findSource = (
  ts: typeof TS,
  parsed: TS.ParsedCommandLine,
  module: string
): string | undefined => {
  const nameOf = (fileName: string) =>
    basename(fileName).replace(/\.[mc]?[jt]sx?$/, '')
  const ignoreCase = !ts.sys.useCaseSensitiveFileNames
  const toComparable = (fileName: string) =>
    ignoreCase ? resolve(fileName).toLowerCase() : resolve(fileName)
  const target = toComparable(module)
  return parsed.fileNames
    .filter(fileName => nameOf(fileName) === nameOf(module))
    .find(
      fileName =>
        toComparable(fileName) === target ||
        (TYPE_SCRIPT_FILE.test(fileName) &&
          ts
            .getOutputFileNames(parsed, fileName, ignoreCase)
            .some(output => toComparable(output) === target))
    )
}

/**
 * The source that a compiled module's source map names, if it's the only one and it exists
 */
const readMappedSource = (module: string): string | undefined => {
  const mapFile = `${module}.map`
  if (!existsSync(mapFile)) {
    return undefined
  }
  try {
    const { sources, sourceRoot } = JSON.parse(
      readFileSync(mapFile, 'utf8')
    ) as { sources?: string[]; sourceRoot?: string }
    if (sources?.length !== 1) {
      return undefined
    }
    const source = resolve(dirname(module), sourceRoot ?? '', sources[0])
    return TYPE_SCRIPT_FILE.test(source) ? source : undefined
  } catch {
    return undefined
  }
}
