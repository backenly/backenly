import { SITE_URL } from '../metadata'

/**
 * Small Markdown builders for the page copies (./registry.ts).
 *
 * The site's own content strings already use two inline conventions:
 * `code` in backticks and [label](/path) links. Both are Markdown, so a
 * string passes through as is, except that a site-relative link becomes
 * absolute: a copy is often read away from backenly.com, pasted into an
 * agent's context or a chat, where /pricing resolves to nothing.
 */

/** `[label](/path)` → `[label](https://backenly.com/path)`. Other links are left alone. */
export function absolute(text: string): string {
  return text.replace(/\]\((\/[^)\s]*)\)/g, (_m, path: string) => `](${SITE_URL}${path === '/' ? '' : path})`)
}

/** A site path or absolute URL as an absolute URL. */
export function url(pathOrUrl: string): string {
  if (/^https?:\/\//.test(pathOrUrl) || pathOrUrl.startsWith('mailto:')) return pathOrUrl
  return pathOrUrl === '/' ? SITE_URL : `${SITE_URL}${pathOrUrl}`
}

export function link(label: string, pathOrUrl: string): string {
  return `[${label}](${url(pathOrUrl)})`
}

/** One block per call, separated by a blank line; empty blocks are dropped. */
export function blocks(...parts: (string | false | null | undefined)[]): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join('\n\n')
}

/** A title used as a run-in sentence: "**Title.** body". Adds the full stop only when it has no ending of its own. */
export function runIn(title: string): string {
  return `**${/[.!?:]$/.test(title) ? title : `${title}.`}**`
}

export function heading(level: 1 | 2 | 3, text: string): string {
  return `${'#'.repeat(level)} ${text}`
}

export function bullets(items: readonly string[]): string {
  return items.map((item) => `- ${absolute(item)}`).join('\n')
}

export function numbered(items: readonly string[]): string {
  return items.map((item, i) => `${i + 1}. ${absolute(item)}`).join('\n')
}

/** Numbered steps as the site's <Steps> renders them: "1. **Title.** body". */
export function steps(items: readonly { title: string; body: string }[]): string {
  return items.map((step, i) => `${i + 1}. ${runIn(step.title)} ${absolute(step.body)}`).join('\n')
}

/** A fenced block, with a fence longer than any backtick run inside the code. */
export function code(language: string, body: string): string {
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${language}\n${body.replace(/\n+$/, '')}\n${fence}`
}

/**
 * One table cell. Backslashes are escaped before pipes: otherwise a cell that
 * already holds `\|` becomes `\\|`, an escaped backslash followed by a column
 * break, and the row splits.
 */
function cell(text: string): string {
  return absolute(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** A GitHub-flavoured table. Backslashes, pipes and newlines inside cells are escaped. */
export function table(columns: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${columns.map(cell).join(' | ')} |`
  const rule = `| ${columns.map(() => '---').join(' | ')} |`
  return [head, rule, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n')
}

/** Question-and-answer pairs, each question a third-level heading. */
export function faq(items: readonly { q: string; a: string }[], title = 'Questions'): string {
  if (items.length === 0) return ''
  return blocks(heading(2, title), ...items.map((item) => blocks(heading(3, item.q), absolute(item.a))))
}

/** A YAML scalar, quoted whenever plain style could misread it. */
function yaml(value: string): string {
  const plain =
    /^[\w .,()/:-]+$/.test(value) &&
    !/^[-?:,[\]{}#&*!|>'"%@`\s]/.test(value) &&
    !value.includes(': ') &&
    !value.includes(' #') &&
    !value.endsWith(':')
  return plain ? value : JSON.stringify(value)
}

export type CopyMeta = {
  title: string
  description: string
  /** The page's path, e.g. `/docs/database`. */
  path: string
  /** ISO date of the content's last real edit, where the content records one. */
  updated?: string
}

/** YAML front matter: where the copy comes from and how fresh it is. */
export function frontMatter(meta: CopyMeta, markdownPath: string): string {
  const fields: [string, string][] = [
    ['title', meta.title],
    ['description', meta.description],
    ['url', url(meta.path)],
    ['markdown_url', url(markdownPath)],
    ...(meta.updated ? ([['updated', meta.updated]] as [string, string][]) : []),
  ]
  return ['---', ...fields.map(([k, v]) => `${k}: ${yaml(v)}`), '---'].join('\n')
}
