'use client'

import { useId, useState } from 'react'
import Link from 'next/link'
import { ArrowRight, HelpCircle, Plus } from 'lucide-react'
import { ROUTES } from '@/components/site/SiteShell'
import { BODY, HEADING, MEASURE } from '@/components/site/tokens'
import { safeJsonLd } from '@/lib/security/safe-jsonld'
import { BOX_TITLE, Tag } from './Box'
import { SECTION, TEXT_LINK, WRAP } from './tokens'
import { HOME_FAQ } from './faq-data'

/* ─────────────────────────────────────────────────────────────
   v8 (2026-11-14): v7's FAQ in the v8 type and spacing, every answer closed
   until asked for. Questions, answers and structured data are v7's. Not a
   box (founders, 2026-11-15: "these sections dont need boxes"): it sits on
   the page in the container, its edges on the logo's, like the live page.

   FAQ (founders, 2026-10-14, with a screenshot of the live page's end:
   "use the 2nd image as reference and make it professional").

   The live FAQ (origin/main app/page.tsx, FaqSection): the same layout,
   accordion, questions and FAQPage structured data. The title takes the
   page's section-title type, so it reads like every other headline here.

   Answers are the live ones, corrected only where the code says otherwise:
     · Not every destructive call waits. The gated set is named instead
       (lib/mcp/approvals.ts, lib/ai/brain/tools.ts DESTRUCTIVE_TOOLS), and row
       writes are said to run as normal.
     · "Every applied change captures a rollback snapshot" is false: a table
       drop takes none, so the request row itself says "not auto-reversible".
     · Verification of a schema change is a read-back from the live database,
       not "real requests".
     · The self-healing fixes are rule-based, but the loop also writes model
       diagnoses, so "runs no model" is out.
     · Review Queue and change history are retired names: requests wait under
       "Waiting on you", activity is the agent journal, and rollback is
       restore points.
   "The person who built it" became "the people": Backenly has two founders.
───────────────────────────────────────────────────────────── */

const faqs = HOME_FAQ

const faqSchema = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: faqs.map((faq) => ({
    '@type': 'Question',
    name: faq.q,
    acceptedAnswer: { '@type': 'Answer', text: faq.a },
  })),
}

export function FaqV8() {
  // Every answer starts closed: the questions are the scan, the answers are there when wanted.
  const [openIndex, setOpenIndex] = useState<number | null>(null)

  return (
    <section aria-labelledby="faq-heading" className={SECTION}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(faqSchema) }} />
      <div id="faq" className={`${WRAP} grid scroll-mt-[92px] gap-[40px] lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:gap-[64px]`}>
        <div className="lg:sticky lg:top-[112px] lg:self-start">
          <Tag icon={HelpCircle}>Questions</Tag>
          <h2 id="faq-heading" className={`mt-[24px] max-w-[14ch] ${BOX_TITLE}`}>
            Questions before you trust us with production
          </h2>
          <p className="mt-[20px] max-w-[36ch] text-[16px] leading-[1.6] text-zinc-400">
            Anything else, ask the people who built it.
          </p>
          <div className="mt-[28px] flex flex-wrap gap-x-[24px] gap-y-[12px]">
            <Link href={ROUTES.docs} className={TEXT_LINK}>
              Read the docs
              <ArrowRight aria-hidden className="h-[15px] w-[15px]" />
            </Link>
            <a href={ROUTES.founder} target="_blank" rel="noopener noreferrer" className={TEXT_LINK}>
              Book 30 minutes
              <ArrowRight aria-hidden className="h-[15px] w-[15px]" />
            </a>
          </div>
        </div>

        <div className="border-t border-white/[0.08]">
          {faqs.map((faq, index) => (
            <FaqItem
              key={faq.q}
              faq={faq}
              open={openIndex === index}
              onToggle={() => setOpenIndex(openIndex === index ? null : index)}
            />
          ))}
        </div>
      </div>
    </section>
  )
}

function FaqItem({
  faq,
  open,
  onToggle,
}: {
  faq: (typeof faqs)[number]
  open: boolean
  onToggle: () => void
}) {
  const panelId = useId()

  return (
    <div className="border-b border-white/[0.08]">
      <h3>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={panelId}
          className="group flex min-h-[44px] w-full items-center justify-between gap-[24px] py-[22px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60 md:py-[26px]"
        >
          <span
            className={`min-w-0 text-[16px] transition-colors duration-200 md:text-[18px] ${HEADING} ${
              open ? 'text-white' : 'text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-white'
            }`}
          >
            {faq.q}
          </span>
          <span
            aria-hidden
            className={`flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full border transition-[transform,border-color,background-color] duration-300 ${
              open ? 'rotate-45 border-white/25 bg-white/[0.06]' : 'border-white/[0.10] group-hover:border-white/25'
            }`}
          >
            <Plus className="h-[14px] w-[14px] text-zinc-300" />
          </span>
        </button>
      </h3>
      {/* Every answer stays in the DOM, collapsed rather than unmounted, as in
          components/site/Faq.tsx: the FAQPage data above describes all eight
          answers, and a crawler only reads the ones on the page. Closed is
          `invisible`, so it is also out of the accessibility tree and tab order. */}
      <div
        id={panelId}
        className={`grid transition-[grid-template-rows,opacity,visibility] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
          open ? 'visible grid-rows-[1fr] opacity-100' : 'invisible grid-rows-[0fr] opacity-0'
        }`}
      >
        <div className="overflow-hidden">
          <p className={`${MEASURE} pb-[28px] pr-[48px] ${BODY} text-zinc-400 [text-wrap:pretty]`}>{faq.a}</p>
        </div>
      </div>
    </div>
  )
}
