import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type DefaultTheme } from 'vitepress'
import llmstxt from 'vitepress-plugin-llms'
import { checkAnchors } from './anchors'
import { checkMarkdownLinks, makeMarkdownLinksAbsolute } from './markdown-links'
import { writeRedirectStubs } from './redirect-stubs'

// Served by GitHub Pages as the node-ts/bus project site
const ORIGIN = 'https://node-ts.github.io'
const BASE = '/bus/'
const SITE_URL = `${ORIGIN}/bus`
const REPOSITORY_URL = 'https://github.com/node-ts/bus'
const TITLE = '@node-ts/bus'
const DESCRIPTION =
  'Reliable events and sagas between TypeScript services, on the broker and database you already run.'

const readText = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')

/**
 * What the home page is about, for search engines
 */
const STRUCTURED_DATA = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareSourceCode',
  name: TITLE,
  description: `A service bus for Node.js and TypeScript. ${DESCRIPTION}`,
  url: `${SITE_URL}/`,
  image: `${SITE_URL}/og.png`,
  codeRepository: REPOSITORY_URL,
  programmingLanguage: 'TypeScript',
  runtimePlatform: 'Node.js',
  license: `${REPOSITORY_URL}/blob/master/LICENSE`
}

/**
 * The API reference sidebar that typedoc writes next to the generated pages. It only exists once `docs:api` has run,
 * which `docs:dev` and `docs:build` do first.
 */
const apiSidebar = (): DefaultTheme.SidebarItem[] => {
  const file = fileURLToPath(
    new URL('../api/typedoc-sidebar.json', import.meta.url)
  )
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
}

const gettingStarted: DefaultTheme.SidebarItem[] = [
  {
    text: 'Getting started',
    items: [
      { text: 'Installation', link: '/getting-started/installation' },
      { text: 'Handling messages', link: '/getting-started/handling-messages' },
      {
        text: 'Creating a service with create-bus-app',
        link: '/getting-started/create-app'
      }
    ]
  }
]

const tutorial: DefaultTheme.SidebarItem[] = [
  {
    text: 'Tutorial',
    link: '/tutorial',
    items: [
      { text: '1. A first message', link: '/tutorial/first-message' },
      {
        text: '2. A broker and a database',
        link: '/tutorial/broker-and-database'
      },
      { text: '3. A second service', link: '/tutorial/second-service' },
      { text: '4. When things fail', link: '/tutorial/failures' },
      { text: '5. A saga', link: '/tutorial/saga' },
      {
        text: '6. Everything in containers',
        link: '/tutorial/containers'
      }
    ]
  }
]

/**
 * The sidebar of the guide, which stays the same on every page in it, whichever folder the page is in. Labels are the
 * pages' titles, in the words that a reader would search for. The last groups are collapsed until one of their pages is
 * open, so that the list stays short.
 */
const guide: DefaultTheme.SidebarItem[] = [
  {
    text: 'Introduction',
    items: [
      { text: 'Concepts', link: '/guide/concepts' },
      {
        text: 'Splitting a system into services',
        link: '/guide/splitting-a-system'
      },
      { text: 'Comparison', link: '/guide/comparison' },
      {
        text: 'Coming from NServiceBus or MassTransit',
        link: '/guide/nservicebus-masstransit'
      }
    ]
  },
  {
    text: 'Messages and handlers',
    link: '/guide/messages',
    items: [
      { text: 'Commands', link: '/guide/messages/commands' },
      { text: 'Events', link: '/guide/messages/events' },
      { text: 'Message attributes', link: '/guide/message-attributes' },
      {
        text: 'Message ids',
        link: '/guide/message-attributes/message-id'
      },
      { text: 'Message schemas', link: '/guide/messages/schemas' },
      {
        text: 'Changing a message',
        link: '/guide/messages/changing-a-message'
      },
      { text: 'Dates and classes in messages', link: '/guide/serializers' },
      {
        text: 'Generating message types',
        link: '/guide/serializers/message-types'
      },
      {
        text: 'Messages from other systems',
        link: '/guide/messages/system-messages'
      }
    ]
  },
  {
    text: 'Workflows (sagas)',
    link: '/guide/workflows',
    items: [
      {
        text: 'Writing a workflow',
        link: '/guide/workflows/creating-a-workflow'
      },
      {
        text: "Finding a message's workflow",
        link: '/guide/workflows/handling'
      },
      { text: 'Workflow state', link: '/guide/workflows/state' },
      { text: 'Timeouts', link: '/guide/workflows/timeouts' },
      { text: 'Request and reply', link: '/guide/workflows/request-reply' },
      {
        text: 'Undoing a step (compensation)',
        link: '/guide/workflows/compensation'
      },
      { text: 'A complete workflow', link: '/guide/workflows/example' }
    ]
  },
  {
    text: 'Reliability',
    items: [
      { text: 'Retries and dead letters', link: '/guide/recoverability' },
      {
        text: 'Idempotent handlers and duplicate messages',
        link: '/guide/idempotent-handlers'
      },
      { text: 'Transactional outbox', link: '/guide/outbox' },
      { text: 'Using an ORM with the outbox', link: '/guide/outbox-orms' },
      { text: 'Delayed delivery', link: '/guide/delayed-delivery' },
      { text: 'Recurring messages', link: '/guide/recurring-messages' },
      { text: 'Long tasks', link: '/guide/long-running-processes' }
    ]
  },
  {
    text: 'In your application',
    items: [
      { text: 'Testing', link: '/guide/testing' },
      { text: 'Dependency injection', link: '/guide/dependency-injection' },
      { text: 'NestJS', link: '/guide/nestjs' },
      { text: 'Middleware', link: '/guide/middleware' },
      { text: 'Logging', link: '/guide/loggers' },
      { text: 'Several buses in one process', link: '/guide/multiple-buses' }
    ]
  },
  {
    text: 'Running in production',
    items: [
      { text: 'Deploying', link: '/guide/deploying' },
      { text: 'Health checks', link: '/guide/health-checks' },
      { text: 'Provisioning', link: '/guide/provisioning' },
      { text: 'Pruning old queues and subscriptions', link: '/guide/pruning' },
      { text: 'Shutting down cleanly', link: '/getting-started/shutting-down' },
      {
        text: 'Monitoring and scaling',
        link: '/guide/scaling-and-monitoring'
      },
      { text: 'Benchmarks', link: '/guide/benchmarks' },
      { text: 'Handling dead letters', link: '/guide/dead-letters' },
      { text: 'OpenTelemetry', link: '/guide/opentelemetry' },
      { text: 'Wide events', link: '/guide/wide-events' },
      { text: 'Bundling', link: '/guide/bundling' }
    ]
  },
  {
    text: 'Transports (brokers)',
    link: '/transports',
    collapsed: true,
    items: [
      { text: 'RabbitMQ', link: '/transports/rabbitmq' },
      { text: 'Amazon SQS', link: '/transports/amazon-sqs' },
      { text: 'AWS Lambda (SQS)', link: '/transports/sqs-lambda' },
      { text: 'Azure Service Bus', link: '/transports/azure-service-bus' },
      { text: 'Google Cloud Pub/Sub', link: '/transports/google-pubsub' },
      { text: 'Redis', link: '/transports/redis' },
      { text: 'NATS', link: '/transports/nats' },
      { text: 'Postgres as a queue', link: '/transports/postgres' }
    ]
  },
  {
    text: 'Persistence (databases)',
    link: '/persistence',
    collapsed: true,
    items: [
      { text: 'Postgres', link: '/persistence/postgres' },
      { text: 'MySQL and MariaDB', link: '/persistence/mysql' },
      { text: 'MongoDB', link: '/persistence/mongodb' }
    ]
  },
  {
    text: 'Extending the bus',
    collapsed: true,
    items: [
      { text: 'Custom transports', link: '/transports/custom' },
      { text: 'Custom persistence', link: '/persistence/custom' }
    ]
  }
]

/**
 * The sidebar of domain-driven design, which has a package of its own that the bus doesn't need
 */
const ddd: DefaultTheme.SidebarItem[] = [
  { text: 'Domain-driven design', link: '/ddd' },
  {
    text: 'DDD tutorial',
    link: '/ddd/tutorial',
    items: [
      {
        text: '1. An aggregate and its rules',
        link: '/ddd/tutorial/aggregate'
      },
      { text: '2. In Postgres', link: '/ddd/tutorial/postgres' },
      { text: '3. On the bus', link: '/ddd/tutorial/handlers' }
    ]
  },
  {
    text: 'DDD guide',
    items: [
      { text: 'Aggregates and domain events', link: '/ddd/aggregates' },
      { text: 'Saving an aggregate', link: '/ddd/repositories' },
      { text: 'Stores for Postgres, MongoDB and ORMs', link: '/ddd/stores' },
      { text: 'Concurrent changes and duplicates', link: '/ddd/concurrency' },
      { text: 'Testing', link: '/ddd/testing' },
      { text: 'Bounded contexts', link: '/ddd/bounded-contexts' },
      { text: 'Common mistakes', link: '/ddd/common-mistakes' },
      { text: 'Plain functions instead of classes', link: '/ddd/functions' },
      { text: 'NestJS and other containers', link: '/ddd/containers' },
      { text: 'Upgrading from 0.2', link: '/ddd/upgrading' }
    ]
  },
  {
    text: 'DDD with the bus',
    items: [
      { text: 'Publishing events', link: '/ddd/integration-events' },
      { text: 'Several aggregates and workflows', link: '/ddd/workflows' }
    ]
  }
]

const referenceGroup: DefaultTheme.SidebarItem = {
  text: 'Reference',
  items: [
    { text: 'API reference', link: '/api/' },
    { text: 'Upgrading to 2.0', link: '/upgrading/v2' }
  ]
}

/**
 * A sidebar for each package's API reference, with only that package's pages, so a page doesn't render the sidebar
 * of every package. The reference landing pages list the packages.
 */
const apiSidebars = (): DefaultTheme.SidebarMulti => {
  const packages = apiSidebar()
  const packageLinks: DefaultTheme.SidebarItem = {
    text: 'Packages',
    items: packages.map(({ text, link }) => ({ text, link }))
  }
  return {
    '/api/': [referenceGroup, packageLinks],
    '/upgrading/': [referenceGroup, packageLinks],
    ...Object.fromEntries(
      packages.map(item => [
        item.link!.replace(/index(\.md)?$/, ''),
        [referenceGroup, { ...item, collapsed: false }]
      ])
    )
  }
}

/**
 * The sidebar as one list for llms.txt, with each group's overview page as its first item. Of the API reference, it only
 * has the first page, which leads to the .md of the others.
 */
const llmsSidebar = (): DefaultTheme.SidebarItem[] =>
  [...gettingStarted, ...tutorial, ...guide, ...ddd, referenceGroup].map(
    group => ({
      text: group.text,
      items: [
        ...(group.link ? [{ text: group.text, link: group.link }] : []),
        ...(group.items ?? [])
      ]
    })
  )

export default defineConfig({
  lang: 'en-AU',
  title: TITLE,
  description: DESCRIPTION,
  base: BASE,
  cleanUrls: true,
  lastUpdated: true,
  // Dead internal links fail the build. buildEnd checks their #sections, which this doesn't.
  ignoreDeadLinks: false,
  srcExclude: ['README.md', 'snippets/**', 'scripts/**', 'typedoc/**'],
  sitemap: { hostname: `${SITE_URL}/` },
  head: [
    [
      'link',
      { rel: 'icon', type: 'image/svg+xml', href: `${BASE}favicon.svg` }
    ],
    ['meta', { name: 'theme-color', content: '#0d9488' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: TITLE }],
    ['meta', { property: 'og:image', content: `${SITE_URL}/og.png` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }]
  ],
  buildEnd({ outDir }) {
    makeMarkdownLinksAbsolute(outDir, SITE_URL)
    const links = checkMarkdownLinks(outDir, SITE_URL)
    console.log(`Checked ${links} links in the markdown for agents`)
    const anchors = checkAnchors(outDir, SITE_URL)
    console.log(`Checked ${anchors} links to a section of a page`)
    const count = writeRedirectStubs(outDir, SITE_URL)
    console.log(`Wrote redirect stubs for ${count} old paths`)
  },
  // The whole title, with the page's titleTemplate, which is only known once the page is rendered
  transformHead: ({ title }) => [
    ['meta', { property: 'og:title', content: title }]
  ],
  transformPageData(pageData) {
    // Generated pages have no source to edit
    if (pageData.relativePath.startsWith('api/')) {
      pageData.frontmatter.editLink = false
      pageData.frontmatter.lastUpdated = false
    }
    // VitePress adds a template without :title after the page's title, which says the same twice. Here it's the whole
    // title. Only the home page wants both, since its title is the name of the library.
    const { titleTemplate } = pageData
    if (
      pageData.relativePath !== 'index.md' &&
      typeof titleTemplate === 'string' &&
      !titleTemplate.includes(':title')
    ) {
      pageData.title = titleTemplate
      pageData.titleTemplate = false
    }
    const canonical = `${SITE_URL}/${pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')}`
    pageData.frontmatter.head ??= []
    pageData.frontmatter.head.push(
      ['link', { rel: 'canonical', href: canonical }],
      ['meta', { property: 'og:url', content: canonical }],
      [
        'meta',
        {
          property: 'og:description',
          content: pageData.description || DESCRIPTION
        }
      ]
    )
    if (pageData.relativePath === 'index.md') {
      pageData.frontmatter.head.push([
        'script',
        { type: 'application/ld+json' },
        JSON.stringify(STRUCTURED_DATA)
      ])
    }
  },
  themeConfig: {
    logo: { src: '/logo.svg', alt: '' },
    siteTitle: TITLE,
    nav: [
      {
        text: 'Getting started',
        link: '/getting-started/installation',
        activeMatch: '^/getting-started/(?!shutting-down)'
      },
      { text: 'Tutorial', link: '/tutorial', activeMatch: '^/tutorial' },
      {
        text: 'Guide',
        link: '/guide/concepts',
        activeMatch:
          '^/(guide/|transports|persistence|getting-started/shutting-down)'
      },
      { text: 'DDD', link: '/ddd', activeMatch: '^/ddd' },
      {
        text: 'Reference',
        activeMatch: '^/(api|upgrading)',
        items: [
          { text: 'API reference', link: '/api/' },
          { text: 'Upgrading to 2.0', link: '/upgrading/v2' },
          {
            text: 'Changelog',
            link: `${REPOSITORY_URL}/blob/master/packages/bus-core/CHANGELOG.md`
          },
          { text: 'Examples', link: `${REPOSITORY_URL}/tree/master/examples` }
        ]
      }
    ],
    sidebar: {
      // Before /getting-started/, since the first path that matches wins
      '/getting-started/shutting-down': guide,
      '/getting-started/': [...gettingStarted, ...tutorial],
      '/tutorial': [...gettingStarted, ...tutorial],
      '/guide/': guide,
      '/transports': guide,
      '/persistence': guide,
      '/ddd': ddd,
      ...apiSidebars()
    },
    socialLinks: [{ icon: 'github', link: REPOSITORY_URL }],
    editLink: {
      pattern: `${REPOSITORY_URL}/edit/master/docs/:path`,
      text: 'Edit this page on GitHub'
    },
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          searchOptions: {
            // The API reference has a page per class, so it would fill the first results for a word such as "retry"
            boostDocument: (id: string) => (id.includes('/api/') ? 0.2 : 1)
          }
        }
      }
    },
    outline: { level: [2, 3] },
    // GitHub Pages serves this for any path without a page, including the old
    // site's pages that docs/redirects.json doesn't map
    notFound: {
      title: 'PAGE NOT FOUND',
      quote:
        "This page isn't here. The docs have moved and been reorganised, so it may have a new address: start from the home page, or search.",
      linkText: 'Go to the home page'
    },
    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright © node-ts contributors'
    }
  },
  vite: {
    plugins: [
      llmstxt({
        customLLMsTxtTemplate: readText('./llms.template.md'),
        customTemplateVariables: {
          example: `\`\`\`ts\n${readText('../snippets/order-saga.ts').trim()}\n\`\`\``
        },
        // The plugin adds the base
        domain: ORIGIN,
        ignoreFiles: ['README.md', 'snippets/**', 'scripts/**', 'typedoc/**'],
        ignoreFilesPerOutput: {
          llmsTxt: ['api/**'],
          // Agents read this file whole, so it only has what they need to use the bus. The plugin has the first page of
          // the API reference as api.md.
          llmsFullTxt: ['api.md', 'api/**', 'upgrading/**']
        },
        sidebar: llmsSidebar(),
        // Keep the text of components such as <Card>, which strips with the HTML
        stripHTML: false
      })
    ]
  }
})
