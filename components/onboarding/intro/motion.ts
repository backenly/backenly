/**
 * The introduction's two curves (round2-B §4 tokens). E-OUT is the console's
 * entrance curve (tailwind.config.ts `ease-out-expo`), E-MOVE the curve for
 * something that moves on screen (HistoryRecord.tsx). No springs anywhere in
 * the introduction (D18).
 */
export const E_OUT = [0.16, 1, 0.3, 1] as const
export const E_MOVE = [0.65, 0, 0.35, 1] as const
