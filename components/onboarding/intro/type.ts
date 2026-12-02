/**
 * The introduction's screen head (round3-C §1): one display headline and one
 * sentence per screen, sized for the 13" laptop the founder judges on.
 *
 *   headline   40/44 regular, -0.035em, white; 32/36 when the viewport is
 *              under 700px tall (1280×650); 28/32 under 640px wide (phones)
 *   sentence   17/26 zinc-300; 16/24 on phones. One line at 1280 (up to
 *              100ch): the demo sentences run about 105 characters, and at
 *              64ch their second line took the height the plate is due
 *              (round3-C sizes the plate 1168×432 at 1280×720 with a
 *              one-line sentence).
 *
 * Both sit in the light's top 420px, where text is zinc-400 or brighter
 * (white about 15:1, zinc-300 about 9:1 over the brightest streak).
 */

export const HEADLINE =
  'text-[28px] font-normal leading-[32px] tracking-[-0.035em] text-white [text-wrap:balance] focus:outline-none sm:text-[40px] sm:leading-[44px] sm:[@media(max-height:699px)]:!text-[32px] sm:[@media(max-height:699px)]:!leading-[36px]'

export const SENTENCE =
  'mt-[10px] max-w-[100ch] text-[16px] leading-[24px] text-zinc-300 [text-wrap:pretty] sm:text-[17px] sm:leading-[26px]'
