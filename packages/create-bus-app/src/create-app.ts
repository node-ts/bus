import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PERSISTENCES, TRANSPORTS } from './options'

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
 * The options chosen for an app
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
const buildPackageJson = (app: App): string => {
  const { devDependencies: ranges } = JSON.parse(
    readFileSync(join(PACKAGE, 'package.json'), 'utf8')
  ) as { devDependencies: Record<string, string> }
  const withRanges = (names: string[]) =>
    Object.fromEntries(
      [...new Set(names)].sort().map(name => [name, ranges[name]])
    )

  const manifest = {
    ...(JSON.parse(readTemplate('app/package.json')) as object),
    name: app.name,
    dependencies: withRanges([
      '@node-ts/bus-core',
      '@node-ts/bus-messages',
      ...optionsOf(app).map(option => option.package)
    ]),
    devDependencies: withRanges([
      '@node-ts/bus-cli',
      '@types/node',
      'typescript'
    ])
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

const buildEnvFile = (app: App): string => {
  const variables = Object.assign({}, ...optionsOf(app).map(({ env }) => env))
  return [
    '# Settings for localhost only, since this file is committed. Put secrets in .env.local,',
    '# which git ignores. Its values win over these, and the environment wins over both.',
    ...Object.entries(variables).map(([name, value]) => `${name}=${value}`),
    ''
  ].join('\n')
}

const buildComposeFile = (app: App): string => {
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
  return readTemplate('app/compose.yaml')
    .replace(
      /^ *# services\n/m,
      services
        .map(service =>
          readTemplate(`services/compose.${service}.yaml`).replace(
            'services:\n',
            ''
          )
        )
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
}

/**
 * Builds the files of an app
 * @param app what to create
 * @returns the content of each file, by its path in the app
 */
export const buildApp = (app: App): Map<string, string> => {
  const files = new Map<string, string>()
  for (const entry of readdirSync(join(TEMPLATE, 'app'), {
    recursive: true,
    withFileTypes: true
  })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name)
        .slice(join(TEMPLATE, 'app').length + 1)
        .replaceAll('\\', '/')
      files.set(path, readTemplate(`app/${path}`))
    }
  }

  // npm leaves .gitignore files out of packages
  files.set('.gitignore', files.get('_gitignore')!)
  files.delete('_gitignore')

  files.set('package.json', buildPackageJson(app))
  files.set('.env', buildEnvFile(app))
  files.set('compose.yaml', buildComposeFile(app))
  files.set(
    'src/transport.ts',
    readTemplate(`transports/${app.transport}/transport.ts`)
  )
  files.set(
    'src/persistence.ts',
    readTemplate(`persistences/${app.persistence}/persistence.ts`)
  )

  const [transport, persistence] = optionsOf(app)
  for (const [path, content] of files) {
    files.set(
      path,
      content
        .replaceAll('my-service', app.name)
        .replaceAll('{{transport}}', transport.label)
        .replaceAll('{{persistence}}', persistence.label)
        .replaceAll('{{services}}', servicesOf(app).join(' '))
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
