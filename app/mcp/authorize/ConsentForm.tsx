'use client'

/**
 * The consent form. It posts to /api/mcp/oauth/authorize and then sends the
 * browser to the MCP client's redirect_uri itself.
 *
 * Why not let the form post and follow the 303: the console's CSP has
 * `form-action 'self'`, which Chromium also applies to where a form
 * submission is redirected. The 303 to the client's callback
 * (http://127.0.0.1:…/callback, cursor://…, https://claude.ai/…) was blocked,
 * and Approve did nothing on screen (production, 2026-11-09). So the form is
 * submitted with fetch, asking for JSON, and the browser goes to the
 * `redirectTo` it returns. A navigation is not a form submission, so
 * `form-action 'self'` stays as strict as it is on every other page.
 *
 * Without JavaScript the same form still posts the ordinary way.
 *
 * Access is two options, both on screen, with neither selected to start
 * (page.tsx says why): Approve asks for one first. It used to be one ticked
 * "Read-only access" box, then two options with Read only selected, and both
 * times a person who clicked Approve without reading got an agent that could
 * change nothing, and did not know why (Hack Hour rehearsal, 2026-12-10).
 * A client that asked only to read is shown Read only and nothing to choose:
 * its token could not write whatever was picked here.
 */

import { useRef, useState, type FormEvent } from 'react'
import { useOnboardingStep } from '@/lib/hooks/useOnboardingStep'

const label = { display: 'block', fontSize: '.8rem', color: '#9a9aa2', margin: '0 0 .4rem' } as const
const field = {
  width: '100%',
  background: '#1c1d23',
  color: '#e6e6e6',
  border: '1px solid #2e2f37',
  borderRadius: 8,
  padding: '.6rem .7rem',
  font: 'inherit',
} as const
const box = { background: '#1c1d23', border: '1px solid #2e2f37', borderRadius: 8, marginBottom: '1.25rem' } as const
const optionTitle = { display: 'block', fontSize: '.9rem' } as const
const optionDetail = { display: 'block', fontSize: '.8rem', color: '#9a9aa2', marginTop: '.15rem' } as const

/** What each access allows. */
const READ_ONLY_ALLOWS = 'The agent can inspect the schema, run read queries and read logs. It cannot change anything.'
const READ_WRITE_ALLOWS = 'Needed to build. The agent can also change this project: its tables, rows and settings.'
const CHOOSE_ACCESS = 'Choose what the agent may do, then approve.'

function AccessOption({
  value,
  title,
  detail,
  divided = false,
  onChoose,
}: {
  value: 'read' | 'write'
  title: string
  detail: string
  divided?: boolean
  onChoose: () => void
}) {
  return (
    <label
      style={{
        display: 'flex',
        gap: '.6rem',
        alignItems: 'flex-start',
        cursor: 'pointer',
        padding: '.8rem .85rem',
        borderTop: divided ? '1px solid #2e2f37' : 0,
      }}
    >
      <input type="radio" name="access" value={value} required onChange={onChoose} style={{ marginTop: '.25rem', accentColor: '#8B5CF6' }} />
      <span>
        <span style={optionTitle}>{title}</span>
        <span style={optionDetail}>{detail}</span>
      </span>
    </label>
  )
}

export default function ConsentForm({
  confirm,
  projects,
  clientName,
  wantsWrite,
}: {
  confirm: string
  projects: Array<{ id: string; name: string }>
  clientName: string
  wantsWrite: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [answered, setAnswered] = useState(false)
  // Which button was pressed: Enter in the form is Approve.
  const pressed = useRef<'approve' | 'deny'>('approve')
  useOnboardingStep('approve_connection', null, answered)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const body = new FormData(event.currentTarget)
    const decision = pressed.current
    pressed.current = 'approve'
    // The form is not validated by the browser (Cancel needs no answer), so the question is asked here.
    if (decision === 'approve' && !body.get('access')) {
      setError(CHOOSE_ACCESS)
      event.currentTarget.querySelector<HTMLInputElement>('input[name="access"]')?.focus()
      return
    }
    body.set('decision', decision)
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(event.currentTarget.action, {
        method: 'POST',
        body,
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
      const out = (await res.json().catch(() => null)) as { redirectTo?: string; error?: string; detail?: string } | null
      if (out?.redirectTo) {
        setAnswered(true)
        window.location.assign(out.redirectTo)
        return
      }
      setError(out?.error ? `${out.error}. ${out.detail ?? ''}`.trim() : 'Backenly could not record your answer. Try again.')
    } catch {
      setError('Backenly could not be reached. Check your connection and try again.')
    }
    setBusy(false)
  }

  return (
    <form method="POST" action="/api/mcp/oauth/authorize" noValidate onSubmit={onSubmit}>
      <input type="hidden" name="confirm" value={confirm} />

      <label style={label} htmlFor="project_id">Project</label>
      <select id="project_id" name="project_id" style={{ ...field, marginBottom: '1.1rem' }} defaultValue={projects[0]?.id}>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>{p.name}</option>
        ))}
      </select>

      <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <legend style={{ ...label, padding: 0 }}>Access</legend>
        {wantsWrite ? (
          <div style={box}>
            <AccessOption value="write" title="Read and write" detail={`${clientName} asked for this. ${READ_WRITE_ALLOWS}`} onChoose={() => setError(null)} />
            <AccessOption value="read" title="Read only" detail={READ_ONLY_ALLOWS} divided onChoose={() => setError(null)} />
          </div>
        ) : (
          <div style={{ ...box, padding: '.8rem .85rem' }}>
            <input type="hidden" name="access" value="read" />
            <span style={optionTitle}>Read only</span>
            <span style={optionDetail}>{clientName} asked to read only. {READ_ONLY_ALLOWS}</span>
          </div>
        )}
      </fieldset>

      {error && (
        <p role="alert" style={{ color: '#f2a1a1', fontSize: '.85rem', margin: '0 0 1rem' }}>{error}</p>
      )}

      <div style={{ display: 'flex', gap: '.6rem' }}>
        <button
          type="submit"
          name="decision"
          value="approve"
          disabled={busy}
          style={{ flex: 1, background: '#e6e6e6', color: '#101116', border: 0, borderRadius: 8, padding: '.65rem', font: 'inherit', fontWeight: 600, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}
        >
          Approve
        </button>
        <button
          type="submit"
          name="decision"
          value="deny"
          disabled={busy}
          onClick={() => {
            pressed.current = 'deny'
          }}
          style={{ flex: 1, background: 'transparent', color: '#9a9aa2', border: '1px solid #2e2f37', borderRadius: 8, padding: '.65rem', font: 'inherit', cursor: busy ? 'default' : 'pointer' }}
        >
          Cancel
        </button>
      </div>
    </form>
  )
}
