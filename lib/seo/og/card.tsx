import { ImageResponse } from 'next/og'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ogCardFor, type OgCard } from './cards'

/**
 * The share card a page shows when its link is posted: 1200×630, in the site
 * card's look (public/og.png): black, the mark and the wordmark, a violet
 * kicker, the page's title in white, one grey line, and the footer the site
 * card carries.
 *
 * Every card is prerendered at build: each `opengraph-image` route exports
 * generateStaticParams where its segment is dynamic. Geist is read from
 * node_modules only while drawing, after the page is known, so a request for
 * an unknown page answers 404 without touching the fonts, which the standalone
 * server does not carry.
 */

export const OG_SIZE = { width: 1200, height: 630 } as const
export const OG_CONTENT_TYPE = 'image/png'

const FONTS = join(process.cwd(), 'node_modules', 'geist', 'dist', 'fonts')

type Font = { name: string; data: Buffer; weight: 400 | 600; style: 'normal' }
let fonts: Promise<Font[]> | null = null

function loadFonts(): Promise<Font[]> {
  fonts ??= Promise.all([
    readFile(join(FONTS, 'geist-sans', 'Geist-SemiBold.ttf')),
    readFile(join(FONTS, 'geist-sans', 'Geist-Regular.ttf')),
    readFile(join(FONTS, 'geist-mono', 'GeistMono-Regular.ttf')),
  ]).then(([semibold, regular, mono]) => [
    { name: 'Geist', data: semibold, weight: 600, style: 'normal' },
    { name: 'Geist', data: regular, weight: 400, style: 'normal' },
    { name: 'Geist Mono', data: mono, weight: 400, style: 'normal' },
  ])
  return fonts
}

/** Cut `text` at a word before `max` characters, so a long line ends cleanly instead of running off the card. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:.]$/, '')}…`
}

/** The title's size: as large as the card allows for its length. */
export function titleSize(title: string): number {
  if (title.length <= 28) return 76
  if (title.length <= 48) return 66
  if (title.length <= 72) return 56
  return 48
}

/** The Backenly mark, as public/favicon.svg draws it. */
function Mark() {
  const rungs = [12, 16, 20]
  return (
    <svg width="56" height="56" viewBox="0 0 32 32">
      <rect width="32" height="32" rx="8" fill="#0F1419" />
      <rect x="8" y="20" width="16" height="3" rx="1" fill="#8B5CF6" />
      <rect x="8" y="14.5" width="16" height="3" rx="1" fill="#A78BFA" />
      <rect x="8" y="9" width="16" height="3" rx="1" fill="#FFFFFF" fillOpacity="0.9" />
      {rungs.map((x) => (
        <line key={`a${x}`} x1={x} y1="12" x2={x} y2="14.5" stroke="#8B5CF6" strokeWidth="1" strokeOpacity="0.6" />
      ))}
      {rungs.map((x) => (
        <line key={`b${x}`} x1={x} y1="17.5" x2={x} y2="20" stroke="#8B5CF6" strokeWidth="1" strokeOpacity="0.6" />
      ))}
    </svg>
  )
}

function Card({ kicker, title, line }: OgCard) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        position: 'relative',
        padding: '60px 72px 56px',
        background: '#000000',
        color: '#FFFFFF',
        fontFamily: 'Geist',
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: -260,
          bottom: -420,
          width: 1100,
          height: 820,
          display: 'flex',
          background: 'radial-gradient(closest-side, rgba(139,92,246,0.20), rgba(0,0,0,0))',
        }}
      />
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: 3,
          display: 'flex',
          background: 'linear-gradient(90deg, rgba(139,92,246,0), #8B5CF6 50%, rgba(167,139,250,0))',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
        <Mark />
        <div style={{ display: 'flex', fontSize: 36, fontWeight: 600, letterSpacing: -0.5 }}>Backenly</div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 1056 }}>
        <div style={{ display: 'flex', fontSize: 28, fontWeight: 600, color: '#A78BFA' }}>{kicker}</div>
        <div
          style={{
            display: 'flex',
            fontSize: titleSize(title),
            fontWeight: 600,
            lineHeight: 1.06,
            letterSpacing: -1.5,
          }}
        >
          {clip(title, 96)}
        </div>
        {line ? (
          <div style={{ display: 'flex', fontSize: 28, fontWeight: 400, lineHeight: 1.38, color: '#A1A1AA' }}>
            {clip(line, 150)}
          </div>
        ) : null}
      </div>
      <div style={{ display: 'flex', fontFamily: 'Geist Mono', fontSize: 20, letterSpacing: 4, color: '#71717A' }}>
        AUTONOMOUS BACKEND PLATFORM • BACKENLY.COM
      </div>
    </div>
  )
}

/** The card for the page at `path`, or 404 for a page without one. */
export async function renderOgCard(path: string): Promise<Response> {
  const card = ogCardFor(path)
  if (!card) return new Response('Not found', { status: 404 })
  return new ImageResponse(<Card {...card} />, { ...OG_SIZE, fonts: await loadFonts() })
}
