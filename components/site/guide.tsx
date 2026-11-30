import Link from 'next/link'
import type { LucideIcon } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { READ, ROW_RULE } from '@/components/docs/tokens'
import { Light, Tag } from '@/components/landing-v8/Box'
import { ButtonLink, Trail } from '@/components/site/kit'
import { ScrollSpy, type SpyItem } from '@/components/site/ScrollSpy'
import { StartButton } from '@/components/site/StartButton'
import { CONTAINER, DISPLAY, HEADING, PANEL, PROSE_LINK, TITLE } from '@/components/site/tokens'

/* ─────────────────────────────────────────────────────────────
   The guides (/guides/*): long technical reads.

   Set as the site's other documents are, the docs pages and the legal pages
   (app/docs/[slug]/page.tsx, components/site/legal.tsx): the docs header
   (crumb, icon chip, gradient title, summary, meta line), the page at a
   reading measure, sections under linkable headings with the docs' dot rows,
   and "On this page" following the scroll at xl. There is no left column: the
   guides are few and link each other at their foot.

   Presentation only. Each guide keeps its words and facts in its own
   content file, held to the code by its conformance test.
───────────────────────────────────────────────────────────── */

/** Long-form guide copy: the docs pages' reading prose. */
export const GUIDE_TEXT = READ

/** "October 24, 2026", the docs' date format (app/docs/content.ts DOCS_UPDATED). */
export function guideDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** The docs' list marker: a small dot on the first line of 15–16px copy. */
function Dot() {
  return <span aria-hidden className="mt-[11px] h-[4px] w-[4px] shrink-0 rounded-full bg-zinc-600" />
}

/**
 * One guide, laid out like a docs page. `crumb` is the guide's short name in
 * the trail; `meta` is the line under the summary; `toc` lists the sections
 * in order, by the ids their `GuideSection`s use.
 */
export function GuideDocument({
  icon: Icon,
  title,
  crumb,
  summary,
  meta,
  toc,
  close,
  closeTitle = 'Try it on a live project',
  closeActions,
  children,
}: {
  icon: LucideIcon
  title: string
  crumb: string
  summary: ReactNode
  meta: ReactNode
  toc: SpyItem[]
  /** The closing panel's line under "Try it on a live project". */
  close: string
  /** A guide whose ask is not "try it" names its own (the migration guide). The default keeps every other guide as it was. */
  closeTitle?: string
  closeActions?: ReactNode
  children: ReactNode
}) {
  return (
    <>
      {/* The landing's painted light, kept low for reading, as on a docs page (site-wide pass, 2026-11-15). */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 isolate h-[520px] overflow-hidden">
        <Light art="a" reach={520} mask="linear-gradient(to bottom, rgba(0,0,0,0.38) 0%, rgba(0,0,0,0.3) 45%, transparent 100%)" />
      </div>

      <div className={`${CONTAINER} relative pb-[120px] pt-[28px] md:pt-[48px]`}>
        <div className="grid gap-[40px] xl:grid-cols-[minmax(0,760px)_200px] xl:justify-between">
          <article className="min-w-0 max-w-[760px] lg:pt-[4px]">
            {/* No entrance: a guide is for reading. */}
            <header className={`border-b pb-[36px] ${ROW_RULE}`}>
              <Trail
                readable
                items={[
                  { label: 'Home', href: '/' },
                  // Not a link: there is no guides index yet.
                  { label: 'Guides' },
                  { label: crumb },
                ]}
              />
              <div className="mt-[24px]">
                <Tag icon={Icon}>Guide</Tag>
              </div>
              <h1 className={`mt-[18px] min-w-0 text-[36px] text-white [text-wrap:balance] sm:text-[42px] md:text-[48px] ${DISPLAY}`}>{title}</h1>
              <p className="mt-[18px] max-w-[64ch] text-[17px] leading-[1.65] tracking-[-0.012em] text-zinc-300 [text-wrap:pretty] md:text-[18px]">
                {summary}
              </p>
              <p className="mt-[20px] flex flex-wrap items-center gap-x-[12px] gap-y-[4px] text-[13px] text-zinc-400">
                {meta}
              </p>
            </header>

            <div className="mt-[48px] flex flex-col gap-[64px]">{children}</div>

            {/* The docs' closing panel shape (components/site/legal.tsx LegalContact), with the ask. */}
            <div
              className={`mt-[72px] flex flex-col gap-[20px] p-[20px] md:flex-row md:items-center md:justify-between md:p-[24px] ${PANEL}`}
            >
              <div className="min-w-0">
                <p className={`text-[16px] text-white ${HEADING}`}>{closeTitle}</p>
                <p className="mt-[6px] max-w-[52ch] text-[15px] leading-[1.65] text-zinc-400 [text-wrap:pretty]">{close}</p>
              </div>
              <div className="flex shrink-0 flex-wrap gap-[10px]">
                {closeActions ?? (
                  <>
                    <StartButton />
                    <ButtonLink href="/docs/connect" variant="secondary">
                      Connect your agent
                    </ButtonLink>
                  </>
                )}
              </div>
            </div>
          </article>

          <aside className="hidden xl:block">
            <div className="sticky top-[100px] pt-[4px]">
              <p className="mb-[12px] text-[13px] font-medium text-zinc-400">On this page</p>
              <ScrollSpy label="On this page" items={toc} readable />
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}

/** The meta line's divider, as on a docs page. Hidden on a phone, where the items stack. */
export function GuideMetaDivider() {
  return <span aria-hidden className="hidden h-[12px] w-px bg-white/[0.12] sm:block" />
}

/** One section under the docs' linkable heading. */
export function GuideSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="scroll-mt-[100px]">
      <h2 id={`${id}-heading`} className={`group text-[23px] text-white md:text-[26px] ${TITLE}`}>
        <a href={`#${id}`} className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
          {title}
          <span aria-hidden className="ml-[8px] text-zinc-600 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
            #
          </span>
        </a>
      </h2>
      <div className="mt-[20px] flex flex-col gap-[20px]">{children}</div>
    </section>
  )
}

/** A sub-heading inside a section. */
export function GuideSubHeading({ children }: { children: ReactNode }) {
  return <h3 className={`mt-[12px] text-[17px] text-white ${HEADING}`}>{children}</h3>
}

/** The docs' "Good to know" rows: a dot, a hairline under each. */
export function GuideRows({ items }: { items: readonly ReactNode[] }) {
  return (
    <ul className={`border-t ${ROW_RULE}`}>
      {items.map((item, index) => (
        <li key={index} className={`flex gap-[12px] border-b py-[16px] ${ROW_RULE}`}>
          <Dot />
          <span className={`min-w-0 ${READ}`}>{item}</span>
        </li>
      ))}
    </ul>
  )
}

/** A source line under a table or a passage. */
export function GuideSourceLine({ children }: { children: ReactNode }) {
  return <p className="text-[14px] leading-[1.65] text-zinc-400">{children}</p>
}

/** A link to a source, opened in a new tab. */
export function GuideSource({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={PROSE_LINK}>
      {children}
    </a>
  )
}

/** Inline code in guide prose. */
export function GuideCode({ children }: { children: string }) {
  return <code className="font-mono text-[13px] text-zinc-200">{children}</code>
}

const PROSE_PARTS = /(`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g
const LINK_PARTS = /^\[([^\]]+)\]\(([^)\s]+)\)$/

/**
 * A guide's content string as prose: `code` as GuideCode, [label](https://…)
 * as a source link, and [label](/path) as a link within the site. The same
 * two conventions every content file uses, so a guide's Markdown copy can
 * print the string as it is.
 */
export function guideProse(text: string): ReactNode {
  return text.split(PROSE_PARTS).map((part, index) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      return <GuideCode key={index}>{part.slice(1, -1)}</GuideCode>
    }
    const link = LINK_PARTS.exec(part)
    if (!link) return part ? <Fragment key={index}>{part}</Fragment> : null
    const [, label, href] = link
    return href.startsWith('/') ? (
      <Link key={index} href={href} className={PROSE_LINK}>
        {label}
      </Link>
    ) : (
      <GuideSource key={index} href={href}>
        {label}
      </GuideSource>
    )
  })
}
