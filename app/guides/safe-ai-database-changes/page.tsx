import type { Metadata } from 'next'
import { DatabaseBackup } from 'lucide-react'
import type { ReactNode } from 'react'
import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { pageMetadata, SITE_URL } from '@/lib/seo/metadata'
import { graph, ORGANIZATION_ID } from '@/lib/seo/schema'
import { SiteShell } from '@/components/site/SiteShell'
import { DataTable, JsonLd, NextLinks, Page, Steps } from '@/components/site/kit'
import {
  GuideCode as Code,
  GuideDocument,
  GuideMetaDivider,
  GuideRows,
  GuideSection,
  GuideSourceLine,
  GuideSubHeading,
  GUIDE_TEXT,
  guideDate,
  guideProse,
} from '@/components/site/guide'
import {
  AUTHORITIES,
  CASE,
  CHANGE_STEPS,
  CHECKPOINTS,
  CHECKPOINTS_INTRO,
  CLOSE,
  CRUMB,
  DESCRIPTION,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  IMPACT_CASES,
  LADDER_RUN,
  META_NOTE,
  NOT_AUTOMATED,
  PATH_INTRO,
  READER_HASHES,
  READ_NEXT,
  RECOVERY_SAFETY,
  SAFE_TO_REVERSE,
  SUMMARY,
  TITLE,
  TOC,
  WHO_INTRO,
  WHO_SOURCE,
  type SectionId,
} from './content'

/* ─────────────────────────────────────────────────────────────
   /guides/safe-ai-database-changes

   One technical guide, written to be checked rather than believed: what
   happens to a schema change an agent makes, why "it can be rolled back" and
   "it is safe to roll back" are different questions, and one production run
   of the expand/contract ladder with its evidence. Every section links the
   source it restates. The facts and the words around them are ./content.ts,
   held to the code and the acceptance record by
   tests/unit/safe-changes-guide-conformance.spec.ts, and the Markdown copy
   (./markdown.ts) renders the same words.

   Set as a document, like the docs and legal pages: components/site/guide.tsx.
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

const code = (text: string) => <Code>{text}</Code>

/** A section under its heading: the rail label, or a longer heading where content.ts gives one. */
function Part({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <GuideSection id={id} title={HEADINGS[id] ?? TOC.find((item) => item.id === id)!.label}>
      {children}
    </GuideSection>
  )
}

const prose = (text: string) => <p className={READ}>{guideProse(text)}</p>

export default function SafeChangesGuide() {
  return (
    <SiteShell>
      <JsonLd json={safeJsonLd(structuredData)} />
      <Page>
        <GuideDocument
          icon={DatabaseBackup}
          title={TITLE}
          crumb={CRUMB}
          summary={SUMMARY}
          meta={
            <>
              <span>Updated {guideDate(GUIDE_UPDATED)}</span>
              <GuideMetaDivider />
              <span>{META_NOTE}</span>
            </>
          }
          toc={[...TOC]}
          close={CLOSE}
        >
          <Part id="who">
            {prose(WHO_INTRO)}
            <DataTable
              caption="What a coding agent, Backenly and a person may each do with a schema change"
              columns={['Who', 'May', 'May not']}
              rows={AUTHORITIES.map((a) => [a.who, a.may, a.mayNot || '—'])}
            />
            <GuideSourceLine>{guideProse(WHO_SOURCE)}</GuideSourceLine>
          </Part>

          <Part id="path">
            {prose(PATH_INTRO)}
            <div className="mt-[8px]">
              <Steps steps={CHANGE_STEPS} />
            </div>
          </Part>

          <Part id="checkpoints">
            {prose(CHECKPOINTS_INTRO)}
            <DataTable
              caption="What Backenly keeps before a schema change, by the change's risk"
              columns={['Risk', 'For example', 'What is kept']}
              rows={CHECKPOINTS.map((c) => [c.risk, c.example, c.protection])}
            />
          </Part>

          <Part id="undo">
            {prose(SAFE_TO_REVERSE.before)}
            <GuideRows items={IMPACT_CASES} />
            {prose(SAFE_TO_REVERSE.after)}
            <DataTable
              caption="Restore plan outcomes and who may run each"
              columns={['Plan', 'Meaning', 'Who may run it']}
              codeFirstColumn
              rows={RECOVERY_SAFETY.map((r) => [r.safety, r.meaning, r.who])}
            />
            {prose(SAFE_TO_REVERSE.automatic)}
          </Part>

          <Part id="case">
            {prose(CASE.intro)}
            <DataTable
              caption="Each step of the production run and its recorded outcome"
              columns={['Step', 'Recorded outcome']}
              codeFirstColumn
              rows={LADDER_RUN.map((r) => [r.rung, r.outcome])}
            />

            <GuideSubHeading>{CASE.hashesHeading}</GuideSubHeading>
            {prose(CASE.hashesIntro)}
            <DataTable
              caption="Hash of the reader function's code before the switch, after it, and after the rollback"
              columns={['Point', 'Code hash', 'Reads']}
              minWidth="min-w-[420px]"
              rows={READER_HASHES.map((r) => [r.point, code(r.hash), code(r.reads)])}
            />

            <GuideSubHeading>{CASE.provedHeading}</GuideSubHeading>
            {CASE.proved.map((p) => (
              <p key={p.slice(0, 32)} className={READ}>
                {guideProse(p)}
              </p>
            ))}
            <GuideSourceLine>{guideProse(CASE.record)}</GuideSourceLine>

            <GuideSubHeading>{CASE.todayHeading}</GuideSubHeading>
            {CASE.today.map((p) => (
              <p key={p.slice(0, 32)} className={READ}>
                {guideProse(p)}
              </p>
            ))}
          </Part>

          <Part id="limits">
            <GuideRows items={NOT_AUTOMATED} />
          </Part>

          <Part id="next">
            <NextLinks items={READ_NEXT.map((item) => ({ ...item }))} />
          </Part>
        </GuideDocument>
      </Page>
    </SiteShell>
  )
}
