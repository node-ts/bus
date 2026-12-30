import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Inline code, which is left alone, or a link's target after what comes before it: `](target)`, `[label]: target`, or
 * an attribute of an HTML tag or component, in either quotes
 */
const CODE_OR_LINK =
  /(`+)(?!`).+?(?<!`)\1(?!`)|(\]\(<?|^\s*\[[^\]]+\]:\s+<?|\s(?:href|src|link)=["'])((?<=')[^\s'>]+|[^\s)>"]+)/g

const isFile = (path: string) => existsSync(path) && statSync(path).isFile()

/**
 * Replaces the target of every link in a file that vitepress-plugin-llms wrote, other than those in code
 * @param markdown a page, or several after each other as in llms-full.txt
 * @param replace gets a target and the URL of the page it's on, and returns what to put there
 */
const replaceLinks = (
  markdown: string,
  replace: (target: string, pageUrl: string) => string
): string => {
  let fence: string | undefined
  let pageUrl = ''
  return markdown
    .split('\n')
    .map((line, i, lines) => {
      const marker = /^[\s>]*(`{3,}|~{3,})/.exec(line)?.[1]
      if (marker && (!fence || marker.startsWith(fence))) {
        fence = fence ? undefined : marker
        return line
      }
      if (fence) {
        return line
      }
      // Each page starts with its address, in frontmatter
      if (lines[i - 1] === '---') {
        pageUrl = /^url: (\S+)$/.exec(line)?.[1] ?? pageUrl
      }
      return line.replace(
        CODE_OR_LINK,
        (match, _code, before: string | undefined, target: string) =>
          before === undefined ? match : before + replace(target, pageUrl)
      )
    })
    .join('\n')
}

/**
 * The files that vitepress-plugin-llms writes: the markdown of each page, llms.txt and llms-full.txt
 */
const markdownFiles = (outDir: string): string[] =>
  readdirSync(outDir, { recursive: true, encoding: 'utf8' })
    .filter(path => /\.md$|^llms(-full)?\.txt$/.test(path))
    .map(path => join(outDir, path))

/**
 * Makes the links in the markdown that the build writes for agents absolute, and has those to a page lead to its
 * markdown. The plugin copies them as they are in the source, where `/guide/workflows` is under the site's base and
 * `../index.md` is relative to a file that it moves, so they'd lead nowhere.
 * @param outDir the build output, before the redirect stubs are written
 * @param siteUrl the site's URL, including its base, such as `https://node-ts.github.io/bus`
 */
export const makeMarkdownLinksAbsolute = (
  outDir: string,
  siteUrl: string
): void => {
  const toAbsolute = (
    target: string,
    pageUrl: string,
    isManyPages: boolean
  ) => {
    // A link within its page needs the page's address in a file that has several
    if (target.startsWith('#')) {
      return isManyPages ? `${pageUrl}${target}` : target
    }
    // Another host, without a scheme
    if (target.startsWith('//')) {
      return `https:${target}`
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(target)) {
      return target
    }
    const page = pageUrl.slice(siteUrl.length + 1).replace(/\.md$/, '')
    // The plugin writes api/index.md to api.md, but its links are still relative to api/
    const folder = isFile(join(outDir, page, 'index.html'))
      ? `/${page}/`
      : `/${page}`
    const { pathname, search, hash } = new URL(target, new URL(folder, siteUrl))
    const path = pathname.replace(/(\/index)?(\.md|\.html)?$|\/$/, '')
    return isFile(join(outDir, `${path}.md`))
      ? `${siteUrl}${path}.md${search}${hash}`
      : `${siteUrl}${pathname}${search}${hash}`
  }

  for (const file of markdownFiles(outDir)) {
    const isManyPages = file.endsWith('llms-full.txt')
    const markdown = replaceLinks(
      readFileSync(file, 'utf8'),
      (target, pageUrl) => toAbsolute(target, pageUrl, isManyPages)
    )
    writeFileSync(file, markdown)
  }
}

/**
 * Checks the links in the markdown that the build writes for agents
 * @param outDir the build output
 * @param siteUrl the site's URL, including its base
 * @returns the number of links
 * @throws if one has no address of its own, or leads to a page of the site that doesn't exist
 */
export const checkMarkdownLinks = (outDir: string, siteUrl: string): number => {
  let count = 0
  const problems: string[] = []

  for (const file of markdownFiles(outDir)) {
    replaceLinks(readFileSync(file, 'utf8'), target => {
      count++
      const report = (problem: string) =>
        problems.push(`${relative(outDir, file)}: ${target} ${problem}`)

      if (!/^([a-z][a-z\d+.-]*:|#)/i.test(target)) {
        report(`doesn't start with ${siteUrl}`)
      } else if (target === siteUrl || target.startsWith(`${siteUrl}/`)) {
        const path = join(outDir, target.slice(siteUrl.length).split(/[?#]/)[0])
        if (![path, `${path}.html`, join(path, 'index.html')].some(isFile)) {
          report("isn't a page or file of the site")
        }
      }
      return target
    })
  }

  if (problems.length) {
    throw new Error(
      `Broken links in the markdown for agents:\n- ${problems.join('\n- ')}`
    )
  }
  return count
}
