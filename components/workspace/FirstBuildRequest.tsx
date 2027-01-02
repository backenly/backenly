'use client'

/**
 * The first build's API, answering: its address and one real request to it.
 *
 *   Your API is live
 *   ┌ GET  https://backenly.com/api/v2/…/tasks?limit=1                 Copy ┐
 *   [Send a test request]
 *   ✓ 200 in 84 ms. No rows: nobody is signed in, so the table shows none.
 *   ┌ curl "https://…" -H "x-api-key: proj_live_…"                     Copy ┐
 *
 * The request is the one the person's app will make: this browser, the public
 * address, and the project's publishable key (made on the first use, and safe
 * to show). It is sent without a referrer, so it is counted as the project's
 * own first request rather than as the console looking at itself
 * (lib/traffic/request-recorder.ts isProjectTraffic): the person asked for it.
 *
 * What came back is shown as it came back. An empty list is the usual answer,
 * because the rules keep rows to the people they belong to, and the line says
 * that rather than leaving it to look like a failure.
 */

import { useEffect, useState } from 'react'
import { CopyButton, KitButton, StatusGlyph } from '@/components/inspector/kit'
import { EDGE, R_PANEL, WELL } from '@/components/console/tokens'
import { getProject } from '@/lib/api/projects'
import { track } from '@/lib/product-analytics/client'

/** What a test request came back with. */
export interface TestAnswer {
  ok: boolean
  status: number | null
  ms: number
  rows: number | null
  body: string
}

const MAX_BODY = 600

/** The first row's address: what the test asks for, and what the curl line copies. */
export const firstRequestUrl = (restBaseUrl: string, table: string) => `${restBaseUrl}/${encodeURIComponent(table)}?limit=1`

/** The answer, in one line a person can act on. */
export function answerLine(a: TestAnswer): string {
  if (a.status === null) return 'No answer. Check your connection and try again.'
  const said = `${a.status} in ${a.ms.toLocaleString('en-US')} ms.`
  if (!a.ok) return `${said} The API answered, and refused this request.`
  if (a.rows === 0) return `${said} No rows: nobody is signed in, or the table is empty.`
  return `${said} Your API is answering.`
}

export async function sendTestRequest(url: string, key: string): Promise<TestAnswer> {
  const started = performance.now()
  try {
    const res = await fetch(url, {
      headers: { 'x-api-key': key },
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
    const text = await res.text()
    const ms = Math.round(performance.now() - started)
    let rows: number | null = null
    try {
      const parsed = JSON.parse(text)
      rows = Array.isArray(parsed) ? parsed.length : null
    } catch {
      rows = null
    }
    return { ok: res.ok, status: res.status, ms, rows, body: text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}…` : text }
  } catch {
    return { ok: false, status: null, ms: Math.round(performance.now() - started), rows: null, body: '' }
  }
}

const CODE = 'min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-[3px] font-mono text-[12.5px] leading-[20px] text-zinc-200 [scrollbar-width:thin]'
const WELL_ROW = `flex items-start gap-[12px] ${R_PANEL} border ${EDGE} ${WELL} py-[8px] pl-[16px] pr-[8px]`

export function FirstBuildRequest({ projectId, table }: { projectId: string; table: string }) {
  const [base, setBase] = useState<string | null>(null)
  const [key, setKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [answer, setAnswer] = useState<TestAnswer | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getProject(projectId)
      .then((p) => {
        if (!cancelled) setBase(p.restBaseUrl ?? null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [projectId])

  if (!base) return null
  const url = firstRequestUrl(base, table)

  const send = async () => {
    setBusy(true)
    setProblem(null)
    try {
      let useKey = key
      if (!useKey) {
        const res = await fetch(`/api/projects/${projectId}/anon-key`, { credentials: 'include' })
        const body = (await res.json().catch(() => null)) as { anonKey?: string } | null
        if (!res.ok || !body?.anonKey) {
          setProblem('The project’s publishable key could not be read. Try again.')
          return
        }
        useKey = body.anonKey
        setKey(useKey)
      }
      const got = await sendTestRequest(url, useKey)
      setAnswer(got)
      track('Test Request Sent', { project_id: projectId, outcome: got.ok ? 'success' : 'error' })
    } catch {
      setProblem('The project’s publishable key could not be read. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const curl = key ? `curl "${url}" -H "x-api-key: ${key}"` : null

  return (
    <div className="mt-[20px] space-y-[12px]">
      <h4 className="text-[14px] font-medium leading-[20px] text-zinc-100">Your API is live</h4>
      <div className={WELL_ROW}>
        <code className={CODE}>
          <span className="text-faint">GET </span>
          {url}
        </code>
        <CopyButton value={url} label="Copy address" />
      </div>
      <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[8px]">
        <KitButton onClick={() => void send()} loading={busy}>
          {answer ? 'Send it again' : 'Send a test request'}
        </KitButton>
        <p role="status" aria-live="polite" className="flex min-w-0 items-center gap-[8px] text-[13px] leading-[20px] text-zinc-300">
          {problem ? (
            <>
              <StatusGlyph state="failed" label="Not sent" />
              {problem}
            </>
          ) : answer ? (
            <>
              <StatusGlyph state={answer.ok ? 'done' : 'failed'} label={answer.ok ? 'Answered' : 'Not answered'} />
              {answerLine(answer)}
            </>
          ) : null}
        </p>
      </div>
      {answer && answer.body && (
        <pre className={`max-h-[160px] overflow-auto whitespace-pre-wrap break-words ${R_PANEL} border ${EDGE} ${WELL} px-[16px] py-[10px] font-mono text-[12px] leading-[18px] text-zinc-300`}>
          {answer.body}
        </pre>
      )}
      {answer?.ok && curl && (
        <div className="space-y-[6px]">
          <p className="text-[12.5px] leading-[18px] text-faint">
            The same request from anywhere. This key is publishable: safe in an app, and held to your tables&apos; rules.
          </p>
          <div className={WELL_ROW}>
            <code className={CODE}>{curl}</code>
            <CopyButton value={curl} label="Copy request" />
          </div>
        </div>
      )}
    </div>
  )
}
