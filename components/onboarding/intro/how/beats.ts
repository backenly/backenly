/** The demo screens, in the order a change really takes (DECISIONS D4; round 3 R1). */
export const HOW_BEATS = ['build', 'approve', 'check'] as const
export type HowBeat = (typeof HOW_BEATS)[number]

export function isHowBeat(v: unknown): v is HowBeat {
  return typeof v === 'string' && (HOW_BEATS as readonly string[]).includes(v)
}
