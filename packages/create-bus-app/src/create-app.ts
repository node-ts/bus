import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FRAMEWORKS, PERSISTENCES, TRANSPORTS } from './options'

const PACKAGE = join(__dirname, '..')
const TEMPLATE = join(PACKAGE, 'template')

/**
 * What to create
 */
export interface App {
  /**
   * The app's name, which replaces `my-service` in the template
   */
  name: string
  /**
   * One of `FRAMEWORKS`
   */
  framework: string
  /**
   * One of `TRANSPORTS`
   */
  transport: string
  /**
   * One of `PERSISTENCES`
   */
  persistence: string
}

const readTemplate = (path: string): string =>
  readFileSync(join(TEMPLATE, path), 'utf8')

/**
 * Reads the files in a folder of the template
 * @returns the content of each, by its path in that folder
 */
const readFolder = (folder: string): Map<string, string> => {
  const root = join(TEMPLATE, folder)
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => {
        const path = join(entry.parentPath, entry.name)
          .slice(root.length + 1)
          .replaceAll('\\', '/')
        return [path, readTemplate(`${folder}/${path}`)]
      })
  )
}

/**
 * The transport and persistence chosen for an app
 */
const optionsOf = ({ transport, persistence }: App) => [
  TRANSPORTS[transport],
  PERSISTENCES[persistence]
]

/**
 * The Docker Compose services that an app needs, such as `rabbitmq` and `postgres`
 * @param app the app
 */
export const servicesOf = (app: App): string[] => [
  ...new Set(optionsOf(app).map(({ service }) => service))
]

/**
 * Builds the app's package.json. Its version ranges are the devDependencies of this package, so that Renovate keeps
 * them up to date, and `pnpm pack` replaces `workspace:^` with the versions that this one was released with.
 */
const buildPackageJson = (app: App, template: string): string => {
  const framework = FRAMEWORKS[app.framework]
  const { devDependencies: ranges } = JSON.parse(
    readFileSync(join(PACKAGE, 'package.json'), 'utf8')
  ) as { devDependencies: Record<string, string> }
  const withRanges = (names: string[]) =>
    Object.fromEntries(
      [...new Set(names)].sort().map(name => [name, ranges[name]])
    )

  const manifest = {
    ...(JSON.parse(template) as object),
    name: app.name,
    dependencies: withRanges([
      '@node-ts/bus-core',
      '@node-ts/bus-messages',
      ...framework.dependencies,
      ...optionsOf(app).flatMap(option => [
        option.package,
        ...(option.peerDependencies ?? [])
      ])
    ]),
    devDependencies: withRanges([
      '@node-ts/bus-cli',
      '@types/node',
      'typescript',
      ...framework.devDependencies
    ])
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

const buildPnpmWorkspace = (ignoredBuilds: string[]): string =>
  [
    "# pnpm doesn't install until it's told whether these may run their install scripts. The service doesn't need them to.",
    '# npm and yarn ignore this file.',
    'allowBuilds:',
    ...ignoredBuilds.map(name => `  ${name}: false`),
    ''
  ].join('\n')

const buildEnvFile = (app: App): string => {
  const variables = Object.assign(
    {},
    ...[FRAMEWORKS[app.framework], ...optionsOf(app)].map(({ env }) => env)
  )
  return [
    '# Settings for localhost only, since this file is committed. Put secrets in .env.local,',
    '# which git ignores. Its values win over these, and the environment wins over both.',
    ...Object.entries(variables).map(([name, value]) => `${name}=${value}`),
    ''
  ].join('\n')
}

/**
 * Reads a file with one or more Docker Compose services, to go into another one
 */
const readServices = (path: string): string =>
  readTemplate(path).replace('services:\n', '')

const buildComposeFile = (app: App, template: string): string => {
  const services = servicesOf(app)
  const environment = Object.assign(
    {},
    ...optionsOf(app).map(({ env, service }) =>
      Object.fromEntries(
        Object.entries(env).map(([name, value]) => [
          name,
          // Docker Compose reads the others from the shell or .env, as the app does on the machine, so that both agree
          value.includes('localhost')
            ? value.replace('localhost', service)
            : `\${${name}}`
        ])
      )
    )
  )
  return template
    .replace(
      /^ *# services\n/m,
      services
        .map(service => readServices(`services/compose.${service}.yaml`))
        .join('\n')
    )
    .replace(
      /^ *# environment\n/m,
      Object.entries(environment)
        .map(([name, value]) => `      ${name}: '${value}'\n`)
        .join('')
    )
    .replace(
      /^ *# depends_on\n/m,
      services
        .map(
          service => `      ${service}:\n        condition: service_healthy\n`
        )
        .join('')
    )
    .replace(
      /^ *# app\n/m,
      readServices(`frameworks/${app.framework}/compose.app.yaml`)
    )
}

/**
 * Builds the files of an app
 * @param app what to create
 * @returns the content of each file, by its path in the app
 */
export const buildApp = (app: App): Map<string, string> => {
  const code = `frameworks/${app.framework}`
  const files = new Map([...readFolder('shared'), ...readFolder(`${code}/app`)])

  // npm leaves .gitignore files out of packages
  files.set('.gitignore', files.get('_gitignore')!)
  files.delete('_gitignore')

  files.set('package.json', buildPackageJson(app, files.get('package.json')!))
  files.set('.env', buildEnvFile(app))
  files.set('compose.yaml', buildComposeFile(app, files.get('compose.yaml')!))
  files.set(
    'src/transport.ts',
    readTemplate(`${code}/transports/${app.transport}/transport.ts`)
  )
  files.set(
    'src/persistence.ts',
    readTemplate(`${code}/persistences/${app.persistence}/persistence.ts`)
  )

  const ignoredBuilds = optionsOf(app).flatMap(
    option => option.ignoredBuilds ?? []
  )
  if (ignoredBuilds.length) {
    files.set('pnpm-workspace.yaml', buildPnpmWorkspace(ignoredBuilds))
  }

  const [transport, persistence] = optionsOf(app)
  const placeholders = {
    ...FRAMEWORKS[app.framework].shared,
    transport: transport.label,
    persistence: persistence.label,
    services: servicesOf(app).join(' '),
    develop: optionsOf(app)
      .flatMap(({ develop }) => (develop ? [` ${develop}`] : []))
      .join('')
  }
  // A paragraph of its own, which most options don't have
  files.set(
    'README.md',
    files.get('README.md')!.replace(
      '{{deploy}}\n\n',
      optionsOf(app)
        .flatMap(({ deploy }) => (deploy ? [`${deploy}\n\n`] : []))
        .join('')
    )
  )
  for (const [path, content] of files) {
    files.set(
      path,
      Object.entries(placeholders).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, value),
        content.replaceAll('my-service', app.name)
      )
    )
  }
  return files
}

/**
 * Creates an app
 * @param directory where to create it
 * @param app what to create
 * @throws if one of its files already exists, which is left as it is
 */
export const createApp = (directory: string, app: App): void => {
  for (const [path, content] of buildApp(app)) {
    const file = join(directory, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, { flag: 'wx' })
  }
}
