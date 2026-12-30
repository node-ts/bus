// @ts-check
// A TypeDoc plugin that gives each page of the API reference a `description` in
// its frontmatter, from the first paragraph of its JSDoc. Search results show
// it, and so does the page's markdown for agents.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReflectionKind } from 'typedoc'
import { MarkdownPageEvent } from 'typedoc-plugin-markdown'

const PACKAGES = join(import.meta.dirname, '..', '..', 'packages')

/**
 * Search results cut off what's longer
 */
const MAX_LENGTH = 160

const KINDS = {
  [ReflectionKind.Class]: 'class',
  [ReflectionKind.Enum]: 'enum',
  [ReflectionKind.Function]: 'function',
  [ReflectionKind.Interface]: 'interface',
  [ReflectionKind.TypeAlias]: 'type',
  [ReflectionKind.Variable]: 'constant'
}

/**
 * @param {string} text
 * @returns {string} as much of it as search results show, up to the end of a word
 */
const shorten = text =>
  text.length <= MAX_LENGTH
    ? text
    : `${text.slice(0, MAX_LENGTH).replace(/[\s,;:.(]*\s\S*$/, '')}…`

/**
 * @param {import('typedoc').DeclarationReflection} model
 * @returns {string} the first paragraph of its JSDoc, as plain text
 */
const summaryOf = model => {
  const type = model.type?.type === 'reflection' ? model.type : undefined
  const comment = [model, ...(model.signatures ?? [])]
    .concat(type?.declaration.signatures ?? [])
    .find(({ comment }) => comment?.summary.length)?.comment
  return (
    (comment?.summary ?? [])
      .map(({ text }) => text)
      .join('')
      .split(/\n\s*\n/)[0]
      // HTML, as in the JSDoc of the AWS SDK. Code is kept, for its type arguments
      .replace(/(`[^`]*`)|<\/?[a-z][^<>]*>/gi, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/**
 * @param {import('typedoc').Reflection} model
 */
const describe = model => {
  if (model.isProject()) {
    return 'Every class, function and type that the @node-ts/bus packages export, by package.'
  }
  if (model.kindOf(ReflectionKind.Module)) {
    const { description } = JSON.parse(
      readFileSync(
        join(PACKAGES, model.name.replace('@node-ts/', ''), 'package.json'),
        'utf8'
      )
    )
    return `API reference of ${model.name}. ${description}`
  }
  const summary = summaryOf(
    /** @type {import('typedoc').DeclarationReflection} */ (model)
  )
  return `${model.name}, a${/^[aeiou]/.test(KINDS[model.kind]) ? 'n' : ''} ${KINDS[model.kind]} in ${model.parent?.name}${summary ? `: ${summary}` : '.'}`
}

/**
 * @param {import('typedoc').Application} app
 */
export const load = app => {
  // The theme's changes to the page come first
  app.renderer.on(
    // @ts-expect-error an event of typedoc-plugin-markdown
    MarkdownPageEvent.END,
    page => {
      // JSON strings are YAML strings
      const description = JSON.stringify(shorten(describe(page.model)))
      page.contents = `---\ndescription: ${description}\n---\n\n${page.contents}`
    }
  )
}
