import { ImageResponse } from 'next/og'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ogCardFor, type OgCard } from './cards'

/**
 * The share card a page shows when its link is posted: 1200×630, in the site
 * card's look (public/og.png): black with a violet glow, the mark and the
 * wordmark, a violet kicker, the page's title in white, one grey line, and the
 * footer the site card carries.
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

/**
 * Shorten `text` to fit `max` characters: after its last whole sentence when
 * that sentence leaves at least 40 characters, otherwise at a word, with an
 * ellipsis. A long line then ends cleanly instead of running off the card.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const sentence = cut.lastIndexOf('. ')
  if (sentence >= 40) return cut.slice(0, sentence + 1)
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:.]$/, '')}…`
}

/** The title's size: as large as the card allows for its length. */
export function titleSize(title: string): number {
  if (title.length <= 28) return 76
  if (title.length <= 48) return 66
  if (title.length <= 72) return 56
  return 48
}

/**
 * Card text with its spaces set as three-per-em spaces, each followed by a
 * zero-width break so lines still wrap between words. The renderer measures
 * some words wider than it draws them when they are separated by ordinary
 * spaces (seen with Geist and with its own bundled font), which leaves a gap
 * about twice a space after them. A three-per-em space draws at the width a
 * word space should have, and a line of them measures as it draws.
 */
export function typeset(text: string): string {
  return text.replace(/ /g, '\u2004\u200b')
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
  const size = titleSize(title)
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
        backgroundColor: '#000000',
        backgroundImage:
          'radial-gradient(circle at 16% 118%, rgba(139,92,246,0.30) 0%, rgba(139,92,246,0.10) 32%, rgba(0,0,0,0) 62%)',
        color: '#FFFFFF',
        fontFamily: 'Geist',
      }}
    >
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
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <Mark />
        <div style={{ display: 'flex', marginLeft: 18, fontSize: 36, fontWeight: 600, letterSpacing: -0.5 }}>Backenly</div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', maxWidth: 1056 }}>
        <div style={{ display: 'flex', fontSize: 28, fontWeight: 600, color: '#A78BFA' }}>{typeset(kicker)}</div>
        <div
          style={{
            display: 'flex',
            marginTop: 16,
            fontSize: size,
            fontWeight: 600,
            lineHeight: 1.06,
            letterSpacing: -1.5,
            // Even lines, so a title never ends on one stranded word.
            textWrap: 'balance',
          }}
        >
          {typeset(clip(title, 96))}
        </div>
        {line ? (
          <div style={{ display: 'flex', marginTop: 20, fontSize: 28, fontWeight: 400, lineHeight: 1.38, color: '#A1A1AA' }}>
            {typeset(clip(line, 180))}
          </div>
        ) : null}
      </div>
      <div style={{ display: 'flex', fontFamily: 'Geist Mono', fontSize: 20, letterSpacing: 4, color: '#71717A' }}>
        {typeset('AUTONOMOUS BACKEND PLATFORM • BACKENLY.COM')}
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
