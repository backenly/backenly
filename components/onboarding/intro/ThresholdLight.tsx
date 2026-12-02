import Image from 'next/image'

/**
 * The threshold's light: the landing's painted violet light at the strength
 * Pricing uses, over its film grain, static (onboarding DECISIONS D17).
 *
 * A console-local copy of components/landing-v8/Box.tsx `Light` with the
 * threshold's values written in, not an import of it: importing the landing
 * module from the console would regroup the landing's chunks, and the landing
 * is a reference page that must not change (founders, reference pages). Keep
 * the two in step by hand if the landing's light is ever repainted.
 *
 *   painting  light-b, the one that crosses the top
 *   reach     420px of the canvas's top (300px below md), then gone
 *   strength  0.4, Pricing's (app/pricing/page.tsx), under Pricing's mask
 *   grain     0.28 × 0.4 = 0.112, soft-light, beside the light, not inside it
 *
 * Text in the lit top 420px is zinc-400 or brighter (text-faint fails over
 * the brightest streak there). It sits at -z-10, so its parent must be
 * `relative isolate`: the light paints over the canvas's own background and
 * under everything else on it. It never moves.
 */
const MASK = 'linear-gradient(to bottom, rgba(0,0,0,0.5) 0%, rgba(0,0,0,0.55) 50%, transparent 100%)'
const AREA = 'pointer-events-none absolute inset-x-0 top-0 -z-10 h-[min(100%,300px)] md:h-[min(100%,420px)]'

export function ThresholdLight() {
  return (
    <>
      <div aria-hidden className={`${AREA} overflow-hidden`} style={{ maskImage: MASK, WebkitMaskImage: MASK, opacity: 0.4 }}>
        <Image src="/media/v8/light/light-b.webp" alt="" fill unoptimized sizes="100vw" className="object-cover" style={{ objectPosition: 'center' }} />
      </div>
      <span
        aria-hidden
        className={`${AREA} bg-[url('/media/v8/light/grain.svg')] mix-blend-soft-light`}
        style={{ maskImage: MASK, WebkitMaskImage: MASK, opacity: 0.112 }}
      />
    </>
  )
}
