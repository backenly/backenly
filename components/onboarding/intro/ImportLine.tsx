import Link from 'next/link'
import { FOCUS } from '@/components/console/tokens'
import { SourceMark } from '@/components/migrate/sources'

/**
 * The one quiet line that offers importing, under Your project and on the
 * empty Projects page: Backenly first, moving a backend in second (founder
 * rule 5). Never a choice screen.
 */
export function ImportLine({ href, large = false, className = '' }: { href: string; large?: boolean; className?: string }) {
  return (
    <p
      className={`flex flex-wrap items-center gap-x-[10px] gap-y-[4px] ${large ? 'text-[14px]' : 'text-[13px]'} leading-[20px] text-zinc-400 ${className}`}
    >
      <span className="flex items-center gap-[7px] text-zinc-500" aria-hidden>
        <SourceMark id="supabase" className="h-[13px] w-[13px]" />
        <SourceMark id="firebase" className="h-[13px] w-[13px]" />
        <SourceMark id="postgres" className="h-[13px] w-[13px]" />
      </span>
      <span>Already on Supabase, Firebase or Postgres?</span>
      <Link
        href={href}
        className={`rounded-[4px] font-medium text-zinc-100 underline decoration-white/25 underline-offset-[3px] transition-colors hover:decoration-white/70 ${FOCUS}`}
      >
        Import it
      </Link>
    </p>
  )
}
