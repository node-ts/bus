import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const LINK = /<a\s(?:[^>]*?\s)?href="([^"]*)"/g
const ID = /<[a-z][^>]*?\sid="([^"]+)"/gi

const isFile = (path: string) => existsSync(path) && statSync(path).isFile()

const unescapeHtml = (value: string) =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

/**
 * Checks that every link to a `#section` of the site's pages leads to one that exists, in the HTML that visitors get.
 * VitePress only checks that the page does.
 * @param outDir the build output, before the redirect stubs are written
 * @param siteUrl the site's URL, including its base, such as `https://node-ts.github.io/bus`
 * @returns the number of links to a section
 * @throws if a section doesn't exist or a link can't be read, with the pages that link to it, or if there are no links to
 * a section at all
 */
export const checkAnchors = (outDir: string, siteUrl: string): number => {
  const idsByFile = new Map<string, Set<string>>()
  const idsOf = (file: string): Set<string> => {
    let ids = idsByFile.get(file)
    if (!ids) {
      ids = new Set(
        [...readFileSync(file, 'utf8').matchAll(ID)].map(([, id]) =>
          unescapeHtml(id)
        )
      )
      idsByFile.set(file, ids)
    }
    return ids
  }

  let count = 0
  const problems = new Set<string>()
  const pages = readdirSync(outDir, {
    recursive: true,
    encoding: 'utf8'
  }).filter(path => path.endsWith('.html'))

  for (const page of pages) {
    const pageUrl = `${siteUrl}/${page.replace(/(^|\/)index\.html$|\.html$/, '$1')}`
    for (const [, href] of readFileSync(join(outDir, page), 'utf8').matchAll(
      LINK
    )) {
      const link = unescapeHtml(href)
      try {
        const url = new URL(link, pageUrl)
        const target = `${url.origin}${url.pathname}`
        const isOnSite = target === siteUrl || target.startsWith(`${siteUrl}/`)
        if (!isOnSite || url.hash.length < 2) {
          continue
        }
        count++
        const section = decodeURIComponent(url.hash.slice(1))
        const path = join(
          outDir,
          decodeURIComponent(target.slice(siteUrl.length))
        )
        const file = [path, `${path}.html`, join(path, 'index.html')].find(
          isFile
        )
        if (!file || !idsOf(file).has(section)) {
          problems.add(`${page}: ${link}`)
        }
      } catch (error) {
        // An invalid URL, or one that can't be decoded
        problems.add(`${page}: ${link} (${(error as Error).message})`)
      }
    }
  }

  if (problems.size) {
    throw new Error(
      `Links to a section that doesn't exist, or that can't be read:\n- ${[...problems].join('\n- ')}`
    )
  }
  if (!count) {
    throw new Error(
      `No links to a section found in ${outDir}. Check that LINK still matches the HTML that VitePress writes.`
    )
  }
  return count
}
