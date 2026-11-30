import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { SiteShell } from '@/components/site/SiteShell'
import { BentoCell, CellBody, CellTitle } from '@/components/landing-v7/shared'
import { ButtonLink, JsonLd, Page, PageHero, Section, SectionHead, withCode } from '@/components/site/kit'
import { StartButton } from '@/components/site/StartButton'
import type { ConfigAgentPage } from './data'
import { AgentClose, AgentFaq, AgentNext, BODY_GAP, CellCode, Note, agentStructuredData, agentTrail } from './shared'

/* ─────────────────────────────────────────────────────────────
   /agents/<codex|cline|antigravity> — Backenly from a host set up with one
   command or one block in a config file.

   The Cursor page's shape: the blocks, side by side, with where each goes and
   what to do after saving; then what the agent learns about Backenly and how
   it works before the tools load; then questions, the other agents and the
   close. Content: app/agents/data.ts, held to the Connect page and /mcp by
   tests/unit/agent-pages-conformance.spec.ts.
───────────────────────────────────────────────────────────── */

export function ConfigAgentView({ page }: { page: ConfigAgentPage }) {
  return (
    <SiteShell footerLit>
      <JsonLd json={safeJsonLd(agentStructuredData(page))} />
      <Page>
        <PageHero
          readableTrail
          trail={agentTrail(page)}
          title={page.title}
          lede={page.lede}
          actions={
            <>
              <StartButton />
              <ButtonLink href="/docs/connect" variant="secondary">
                Setup guide
              </ButtonLink>
            </>
          }
        />

        <Section flush aria-labelledby="config">
          <SectionHead id="config" title={page.headings.config} />
          <ul className={`${BODY_GAP} grid gap-3 lg:grid-cols-2`}>
            {page.configs.map((config) => (
              <li key={config.id} className="min-w-0">
                <BentoCell className="h-full">
                  <CellTitle>{config.title}</CellTitle>
                  {/* A floor, so both blocks in the row start on one line. */}
                  <CellBody className="[text-wrap:pretty] lg:min-h-[102px]">{withCode(config.body)}</CellBody>
                  <CellCode code={config.code} language={config.language} label={config.file} />
                </BentoCell>
              </li>
            ))}
          </ul>
          <Note className="mt-[24px]">{page.configNote}</Note>
        </Section>

        <Section aria-labelledby="agent-context">
          <SectionHead id="agent-context" title={page.headings.context} />
          <ul className={`${BODY_GAP} grid gap-3 md:grid-cols-3`}>
            {page.teach.map((cell) => (
              <li key={cell.title} className="min-w-0">
                <BentoCell className="h-full">
                  <CellTitle>{cell.title}</CellTitle>
                  <CellBody className="[text-wrap:pretty]">{withCode(cell.body)}</CellBody>
                </BentoCell>
              </li>
            ))}
          </ul>
          <div className="mt-3">
            <BentoCell>
              <CellTitle>{page.fallback.title}</CellTitle>
              <CellBody className="[text-wrap:pretty]">{withCode(page.fallback.body)}</CellBody>
              <CellCode code={page.fallback.code} />
              <p className="mt-[16px] text-[14px] leading-[1.6] text-faint [text-wrap:pretty]">{withCode(page.fallback.note)}</p>
            </BentoCell>
          </div>
        </Section>

        <AgentFaq id={`${page.slug}-faq`} title={page.headings.faq} items={page.faq} />

        <AgentNext items={page.next} />

        <AgentClose page={page} />
      </Page>
    </SiteShell>
  )
}
