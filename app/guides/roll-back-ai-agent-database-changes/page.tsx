import type { Metadata } from 'next'
import { RotateCcw } from 'lucide-react'
import type { ReactNode } from 'react'
import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { pageMetadata, SITE_URL } from '@/lib/seo/metadata'
import { graph, ORGANIZATION_ID } from '@/lib/seo/schema'
import { SiteShell } from '@/components/site/SiteShell'
import { DataTable, JsonLd, NextLinks, Page, Steps } from '@/components/site/kit'
import { rich } from '@/components/docs/rich'
import {
  GuideDocument,
  GuideMetaDivider,
  GuideRows,
  GuideSection,
  GuideSource as Source,
  GuideSourceLine,
  GuideSubHeading,
  GUIDE_TEXT as READ,
  guideDate,
} from '@/components/site/guide'
import {
  BEFORE,
  CLOSE,
  CRUMB,
  DATA_BACKENLY,
  DATA_GENERAL,
  DATA_METHODS,
  DESCRIPTION,
  FIRST_INTRO,
  GUIDE_PATH,
  GUIDE_UPDATED,
  HEADINGS,
  KINDS,
  LIMITS,
  META_NOTE,
  READ_NEXT,
  SCHEMA_GENERAL,
  SCHEMA_NOTES,
  SCHEMA_STEPS,
  SELECTIVE_HEADING,
  SELECTIVE_INTRO,
  SELECTIVE_STEPS,
  SNAPSHOT_FACTS,
  SOURCES,
  SUMMARY,
  TITLE,
  TOC,
  type SectionId,
} from './content'

/* ─────────────────────────────────────────────────────────────
   /guides/roll-back-ai-agent-database-changes

   For the question people search after an agent got something wrong: how do
   I get back what it changed? Schema and rows roll back differently, so the
   guide separates them first, then gives the general PostgreSQL methods and
   Backenly's own, and says plainly what cannot come back.

   Every word is ./content.ts, which the Markdown copy (./markdown.ts) also
   reads; the facts are held to the code by
   tests/unit/rollback-guide-conformance.spec.ts. Set as the other guides
   are: components/site/guide.tsx.
───────────────────────────────────────────────────────────── */

export const metadata: Metadata = pageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: GUIDE_PATH,
  type: 'article',
  modifiedTime: GUIDE_UPDATED,
})

const URL = `${SITE_URL}${GUIDE_PATH}`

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

/** A section under its heading: the longer one where there is one, else its rail label. */
function Part({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <GuideSection id={id} title={HEADINGS[id] ?? TOC.find((item) => item.id === id)!.label}>
      {children}
    </GuideSection>
  )
}

/** A title and its sentence, as one row. */
const titled = (items: readonly { title: string; body: string }[]) =>
  items.map((item) => (
    <>
      <span className="text-white">{item.title}.</span> {rich(item.body)}
    </>
  ))

export default function RollBackAgentChangesGuide() {
  return (
    <SiteShell>
      <JsonLd json={safeJsonLd(structuredData)} />
      <Page>
        <GuideDocument
          icon={RotateCcw}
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
          <Part id="first">
            <p className={READ}>{rich(FIRST_INTRO)}</p>
            <DataTable
              caption={KINDS.caption}
              columns={[...KINDS.columns]}
              rows={KINDS.rows.map((row) => row.map((cell, i) => (i === 2 ? rich(cell) : cell)))}
            />
            <GuideSourceLine>
              Source: <Source href={SOURCES.history}>lib/changes/resources/core.ts</Source>,{' '}
              <Source href={SOURCES.rowTools}>lib/mcp/runtime-db.ts</Source>
            </GuideSourceLine>
          </Part>

          <Part id="schema">
            {SCHEMA_GENERAL.map((text) => (
              <p key={text} className={READ}>
                {rich(text)}
              </p>
            ))}
            <div className="mt-[8px]">
              <Steps steps={SCHEMA_STEPS} />
            </div>
            <GuideRows items={SCHEMA_NOTES.map((note) => rich(note))} />
            <GuideSourceLine>
              Source: <Source href={SOURCES.restoreDocs}>the agent docs for deploy</Source>,{' '}
              <Source href={SOURCES.recoveryDesign}>docs/CHANGE_RECOVERY.md</Source>
            </GuideSourceLine>
          </Part>

          <Part id="data">
            <p className={READ}>{rich(DATA_GENERAL)}</p>
            <GuideRows items={titled(DATA_METHODS)} />
            <p className={READ}>{rich(DATA_BACKENLY)}</p>
            <GuideRows items={SNAPSHOT_FACTS.map((fact) => rich(fact))} />
            <GuideSubHeading>{SELECTIVE_HEADING}</GuideSubHeading>
            <p className={READ}>{rich(SELECTIVE_INTRO)}</p>
            <div className="mt-[8px]">
              <Steps steps={SELECTIVE_STEPS} />
            </div>
            <GuideSourceLine>
              Source: <Source href={SOURCES.rowTools}>lib/mcp/runtime-db.ts</Source>,{' '}
              <Source href={SOURCES.snapshots}>lib/services/workspace-backup.ts</Source>,{' '}
              <Source href={SOURCES.snapshotPanel}>components/database/DatabaseSnapshots.tsx</Source>
            </GuideSourceLine>
          </Part>

          <Part id="before">
            <GuideRows items={titled(BEFORE)} />
          </Part>

          <Part id="limits">
            <GuideRows items={LIMITS.map((limit) => rich(limit))} />
          </Part>

          <Part id="next">
            <NextLinks items={READ_NEXT.map((item) => ({ ...item }))} />
          </Part>
        </GuideDocument>
      </Page>
    </SiteShell>
  )
}
