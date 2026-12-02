import type { Metadata } from 'next'
import { ListChecks } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { pageMetadata, SITE_URL } from '@/lib/seo/metadata'
import { graph, ORGANIZATION_ID } from '@/lib/seo/schema'
import { SiteShell } from '@/components/site/SiteShell'
import { DataTable, JsonLd, NextLinks, Page, withCode } from '@/components/site/kit'
import { rich } from '@/components/docs/rich'
import {
  GuideDocument,
  GuideMetaDivider,
  GuideRows,
  GuideSection,
  GuideSource as Source,
  GuideSubHeading,
  GUIDE_TEXT,
  guideDate,
} from '@/components/site/guide'
import {
  ACCESSED,
  ALTERNATIVES,
  CLIENT_PROMPT_AFTER,
  CLOSE,
  COMPARISON,
  CRITERIA,
  CRUMB,
  DESCRIPTION,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  INTROS,
  META_NOTES,
  NOTES,
  OPTIONS,
  PRICES_NOTE,
  PRODUCTION_ADVICE_LEAD,
  READ_NEXT,
  SUMMARY,
  TITLE,
  TOC,
  isBackenlySource,
  method,
  sourceLabel,
  type Claim,
  type CriterionId,
  type GroupId,
  type SectionId,
} from './content'

/* ─────────────────────────────────────────────────────────────
   /guides/best-backend-for-claude-code

   A criteria-based guide for choosing the backend a coding agent builds on:
   the questions that matter once an agent writes to production, what seven
   common choices document for each, and when Backenly is the wrong one.
   Backenly wrote it and is one of the seven, so every row restates and links
   its source: the vendor's own pages for the others, this repository for
   Backenly. The facts and the words around them are ./content.ts, held to
   their sources by tests/unit/best-backend-guide-conformance.spec.ts, and the
   Markdown copy (./markdown.ts) renders the same words.

   Set as a document, like the other guide: components/site/guide.tsx.
───────────────────────────────────────────────────────────────────── */


export const metadata: Metadata = pageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: GUIDE_PATH,
  type: 'article',
  modifiedTime: GUIDE_UPDATED,
})

const URL = `${SITE_URL}${GUIDE_PATH}`

const READ = GUIDE_TEXT

const structuredData = graph(
  {
    '@type': 'TechArticle',
    headline: TITLE,
    description: DESCRIPTION,
    datePublished: GUIDE_UPDATED,
    dateModified: GUIDE_UPDATED,
    author: { '@id': ORGANIZATION_ID },
    publisher: { '@id': ORGANIZATION_ID },
    url: URL,
    mainEntityOfPage: { '@type': 'WebPage', '@id': URL },
  },
  {
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
      { '@type': 'ListItem', position: 2, name: CRUMB, item: URL },
    ],
  },
)

/** A section under its heading: the rail label, or a longer heading where content.ts gives one. */
function Part({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <GuideSection id={id} title={HEADINGS[id] ?? TOC.find((item) => item.id === id)!.label}>
      {children}
    </GuideSection>
  )
}

/** The pages a set of claims restates, each once, in order. */
function sourcesOf(claims: readonly Claim[]): string[] {
  return [...new Set(claims.map((c) => c.source))]
}

/** A row's heading: the backend, and under it the pages its cell restates. */
function RowHead({ name, claims }: { name: string; claims: readonly Claim[] }) {
  return (
    <>
      <span className="block">{name}</span>
      <span className="mt-[6px] flex flex-col items-start gap-[2px] text-[13px] font-normal">
        {sourcesOf(claims).map((url) => (
          <Source key={url} href={url}>
            {sourceLabel(url)}
          </Source>
        ))}
      </span>
    </>
  )
}

/**
 * Claims as prose, each about another product followed by the page it
 * restates. Backenly's own statements are not cited inline: the tables link
 * their sources, and a file path in the middle of a sentence reads as noise.
 */
function Cited({ claims }: { claims: readonly Claim[] }) {
  return (
    <>
      {claims.map((c, index) => {
        const cite = !isBackenlySource(c.source)
        const ends = cite && c.text.endsWith('.')
        return (
          <Fragment key={index}>
            {index > 0 && ' '}
            {withCode(ends ? c.text.slice(0, -1) : c.text)}
            {cite && (
              <>
                {' '}
                (<Source href={c.source}>{sourceLabel(c.source)}</Source>)
              </>
            )}
            {ends && '.'}
          </Fragment>
        )
      })}
    </>
  )
}

/** One criterion: its question, and what each backend documents for it. */
function Criterion({ id }: { id: CriterionId }) {
  const criterion = CRITERIA.find((c) => c.id === id)!
  return (
    <>
      <GuideSubHeading>{criterion.title}</GuideSubHeading>
      <DataTable
        caption={`${criterion.title}: what each backend documents, and the page each row restates`}
        columns={['Backend', 'What it documents']}
        minWidth="min-w-[480px]"
        rows={OPTIONS.map((option) => {
          const claims = COMPARISON[option.id][id]
          return [<RowHead key={option.id} name={option.name} claims={claims} />, withCode(claims.map((c) => c.text).join(' '))]
        })}
      />
    </>
  )
}

/** The criteria a comparison section covers, in order. */
function criteriaIn(group: GroupId): CriterionId[] {
  return CRITERIA.filter((c) => c.group === group).map((c) => c.id)
}

export default function BestBackendGuide() {
  return (
    <SiteShell>
      <JsonLd json={safeJsonLd(structuredData)} />
      <Page>
        <GuideDocument
          icon={ListChecks}
          title={TITLE}
          crumb={CRUMB}
          summary={SUMMARY}
          meta={
            <>
              <span>Updated {guideDate(GUIDE_UPDATED)}</span>
              {META_NOTES.map((note) => (
                <Fragment key={note}>
                  <GuideMetaDivider />
                  <span>{note}</span>
                </Fragment>
              ))}
            </>
          }
          toc={[...TOC]}
          close={CLOSE}
        >
          <Part id="criteria">
            <p className={READ}>{rich(INTROS.criteria)}</p>
            <GuideRows
              items={CRITERIA.map((c) => (
                <>
                  <span className="text-white">{c.title}.</span> {c.why}
                </>
              ))}
            />
          </Part>

          <Part id="agent">
            <p className={READ}>{rich(INTROS.agent)}</p>
            {criteriaIn('agent').map((id) => (
              <Criterion key={id} id={id} />
            ))}
            <p className={READ}>
              {PRODUCTION_ADVICE_LEAD} <Cited claims={NOTES.readOnly!} />
            </p>
          </Part>

          <Part id="changes">
            <p className={READ}>{rich(INTROS.changes)}</p>
            {criteriaIn('changes').map((id) => (
              <Fragment key={id}>
                <Criterion id={id} />
                {id === 'destructive' && (
                  <p className={READ}>
                    <Cited claims={NOTES.destructive!} /> {CLIENT_PROMPT_AFTER}
                  </p>
                )}
              </Fragment>
            ))}
          </Part>

          <Part id="running">
            <p className={READ}>{rich(INTROS.running)}</p>
            {criteriaIn('running').map((id) => (
              <Criterion key={id} id={id} />
            ))}
          </Part>

          <Part id="platform">
            <p className={READ}>{rich(INTROS.platform)}</p>
            {criteriaIn('platform').map((id) => (
              <Criterion key={id} id={id} />
            ))}
            <p className={READ}>{PRICES_NOTE}</p>
          </Part>

          <Part id="other">
            <p className={READ}>{rich(INTROS.other)}</p>
            <GuideRows
              items={ALTERNATIVES.map((a) => (
                <>
                  <span className="text-white">{a.when}</span> <Cited claims={a.claims} />
                </>
              ))}
            />
          </Part>

          <Part id="method">
            {method(guideDate(ACCESSED)).map((paragraph) => (
              <p key={paragraph.slice(0, 32)} className={READ}>
                {rich(paragraph)}
              </p>
            ))}
          </Part>

          <Part id="next">
            <NextLinks items={READ_NEXT.map((item) => ({ ...item }))} />
          </Part>
        </GuideDocument>
      </Page>
    </SiteShell>
  )
}
