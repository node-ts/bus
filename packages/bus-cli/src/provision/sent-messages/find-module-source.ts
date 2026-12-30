import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type * as TS from 'typescript'
import {
  LoadedTypeScript,
  loadTypeScript,
  Project,
  readProject
} from '../../type-script'

const TYPE_SCRIPT_FILE = /(?<!\.d)\.[mc]?tsx?$/

/**
 * The TypeScript source of a module, and the project it belongs to
 */
export interface ModuleSource {
  typeScript: LoadedTypeScript
  project: Project
  fileName: string
}

/**
 * Finds the TypeScript source of a module, which may be the JavaScript it's compiled to, and the tsconfig it's compiled
 * with. That's one in the module's folder or the nearest one above it, or a project it references, that includes the
 * module or writes it. A source map with a single source is followed too, for compilers that don't use the tsconfig's
 * `outDir`.
 * @param modulePath the absolute path of the module
 * @returns `undefined` when there's no such source, as in an image that only has the compiled code
 */
export const findModuleSource = (
  modulePath: string
): ModuleSource | undefined => {
  if (!existsSync(modulePath)) {
    return undefined
  }
  const module = realpathSync(modulePath)
  // The first is as good as any for TypeScript that no tsconfig includes, such as a script that Node.js runs itself
  let nearest: ModuleSource | undefined
  let typeScript: LoadedTypeScript | undefined
  for (const directory of parentsOf(module)) {
    for (const configFile of findConfigFiles(directory)) {
      typeScript ??= loadTypeScript(dirname(module))
      for (const project of readProjects(typeScript, configFile)) {
        const fileName = findSource(typeScript.ts, project.parsed, module)
        if (fileName) {
          return { typeScript, project, fileName }
        }
        nearest ??= { typeScript, project, fileName: module }
      }
    }
    if (existsSync(join(directory, '.git'))) {
      break
    }
  }
  if (nearest && TYPE_SCRIPT_FILE.test(module)) {
    return nearest
  }
  const mapped = readMappedSource(module)
  return mapped === undefined ? undefined : findModuleSource(mapped)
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
 * are left out.
 */
function* readProjects(
  typeScript: LoadedTypeScript,
  configFile: string,
  seen = new Set<string>()
): Generator<Project> {
  if (seen.has(configFile)) {
    return
  }
  seen.add(configFile)
  const project = readProject(typeScript, configFile)
  if ('problems' in project) {
    return
  }
  yield project
  for (const reference of project.parsed.projectReferences ?? []) {
    yield* readProjects(
      typeScript,
      resolve(typeScript.ts.resolveProjectReferencePath(reference)),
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
