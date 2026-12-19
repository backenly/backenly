'use client'

import { useEffect, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, HelpCircle, Plus, Send, Trash2 } from 'lucide-react'
import { KitButton, KitInput, KitSwitch } from '@/components/inspector/kit'
import { Panel, Section } from '@/components/autonomy/rows'
import { RefusedLine } from '@/components/console/states'

interface TestChannelAction {
  channel: 'slack' | 'discord'
  decision: 'approve' | 'reject'
  actor: string
  at: string
}

interface ChannelConfig {
  slackEnabled: boolean
  slackChannelId: string
  slackHighRiskChannelId: string
  slackAutonomyChannelId: string
  hasSlackBotToken: boolean
  hasSlackSigningSecret: boolean
  discordEnabled: boolean
  discordChannelId: string
  discordHighRiskChannelId: string
  discordAutonomyChannelId: string
  discordPublicKey: string
  hasDiscordBotToken: boolean
  discordUserMap: Record<string, string>
  alertQuotaWarnings: boolean
  alertDeploys: boolean
  alertErrorSpikes: boolean
  digestEnabled: boolean
  digestFrequency: 'weekly' | 'daily'
  lastDigestSentAt?: string | null
  lastTestAction?: TestChannelAction | null
}

export function ApprovalChannelsSection({
  projectId,
  canAdminister,
}: {
  projectId: string
  canAdminister: boolean
}) {
  const [cfg, setCfg] = useState<ChannelConfig | null>(null)
  const [slackBotToken, setSlackBotToken] = useState('')
  const [slackSigningSecret, setSlackSigningSecret] = useState('')
  const [discordBotToken, setDiscordBotToken] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState<'slack' | 'discord' | null>(null)
  const [simulating, setSimulating] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<'slack' | 'discord' | null>(null)
  const [slackHelpOpen, setSlackHelpOpen] = useState(false)
  const [discordHelpOpen, setDiscordHelpOpen] = useState(false)
  const [newDiscordId, setNewDiscordId] = useState('')
  const [newDiscordEmail, setNewDiscordEmail] = useState('')
  const [pollingUntil, setPollingUntil] = useState<number>(0)

  useEffect(() => {
    if (!pollingUntil || Date.now() > pollingUntil) return
    const timer = setInterval(() => {
      if (Date.now() > pollingUntil) {
        setPollingUntil(0)
        return
      }
      fetch(`/api/projects/${projectId}/approval-channels`, { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.lastTestAction) {
            setCfg((prev) => (prev ? { ...prev, lastTestAction: d.lastTestAction } : d))
          }
        })
        .catch(() => {})
    }, 2000)
    return () => clearInterval(timer)
  }, [pollingUntil, projectId])

  useEffect(() => {
    let live = true
    fetch(`/api/projects/${projectId}/approval-channels`, { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (live && d) setCfg(d)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [projectId])

  if (!cfg) return null

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const slackCallbackUrl = `${origin}/api/integrations/approvals/slack`
  const discordCallbackUrl = `${origin}/api/integrations/approvals/discord`

  const copyUrl = (kind: 'slack' | 'discord', url: string) => {
    void navigator.clipboard.writeText(url)
    setCopied(kind)
    setTimeout(() => setCopied(null), 1800)
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`/api/projects/${projectId}/approval-channels`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slackEnabled: cfg.slackEnabled,
          slackChannelId: cfg.slackChannelId,
          slackHighRiskChannelId: cfg.slackHighRiskChannelId,
          slackAutonomyChannelId: cfg.slackAutonomyChannelId,
          ...(slackBotToken.trim() ? { slackBotToken } : {}),
          ...(slackSigningSecret.trim() ? { slackSigningSecret } : {}),
          discordEnabled: cfg.discordEnabled,
          discordChannelId: cfg.discordChannelId,
          discordHighRiskChannelId: cfg.discordHighRiskChannelId,
          discordAutonomyChannelId: cfg.discordAutonomyChannelId,
          discordPublicKey: cfg.discordPublicKey,
          discordUserMap: cfg.discordUserMap,
          alertQuotaWarnings: cfg.alertQuotaWarnings,
          alertDeploys: cfg.alertDeploys,
          alertErrorSpikes: cfg.alertErrorSpikes,
          digestEnabled: cfg.digestEnabled,
          digestFrequency: cfg.digestFrequency,
          ...(discordBotToken.trim() ? { discordBotToken } : {}),
        }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(j.error || 'Could not save approval channels.')
      } else {
        setCfg(j)
        setSlackBotToken('')
        setSlackSigningSecret('')
        setDiscordBotToken('')
        setStatus('Approval channels saved.')
      }
    } catch {
      setError('Could not save approval channels.')
    } finally {
      setSaving(false)
    }
  }

  const runSimulation = async (
    action: 'send_digest' | 'simulate_quota' | 'simulate_deploy' | 'simulate_error_spike',
    label: string,
  ) => {
    setSimulating(action)
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`/api/projects/${projectId}/approval-channels`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(j.error || `Could not simulate ${label}.`)
      } else {
        setStatus(`${label} sent to enabled channels.`)
        if (action === 'send_digest') {
          setCfg((prev) => (prev ? { ...prev, lastDigestSentAt: new Date().toISOString() } : prev))
        }
      }
    } catch {
      setError(`Could not simulate ${label}.`)
    } finally {
      setSimulating(null)
    }
  }

  const sendTest = async (channel: 'slack' | 'discord') => {
    setTesting(channel)
    setError(null)
    setStatus(null)
    try {
      const res = await fetch(`/api/projects/${projectId}/approval-channels`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok || !j.ok) {
        setError(j.error || `Test ${channel} card failed.`)
      } else {
        setStatus(
          `Test card sent to ${channel === 'slack' ? 'Slack' : 'Discord'}. Click Approve & Run or Dismiss there to test the callback.`,
        )
        setPollingUntil(Date.now() + 60_000)
      }
    } catch {
      setError('Could not send test card.')
    } finally {
      setTesting(null)
    }
  }

  return (
    <Section
      id="approval-channels"
      title="Approval channels"
      description="Approve or dismiss branch merges, destructive changes, and Autonomy fixes from Slack or Discord."
    >
      <Panel>
        <div className="divide-y divide-white/[0.06]">
          {/* Slack */}
          <div className="space-y-3 px-4 py-4 sm:px-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-[13.5px] font-medium text-zinc-100">Slack interactive approvals</h3>
                <p className="text-[12.5px] text-zinc-400">
                  Posts Block Kit cards with Approve &amp; Run / Dismiss buttons.
                </p>
              </div>
              <KitSwitch
                checked={cfg.slackEnabled}
                onChange={(v) => setCfg((c) => (c ? { ...c, slackEnabled: v } : c))}
                disabled={!canAdminister || saving}
                label="Slack interactive approvals"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">Channel ID</label>
                <KitInput
                  value={cfg.slackChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, slackChannelId: e.target.value } : c))}
                  placeholder="C0123456789"
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  Bot Token {cfg.hasSlackBotToken && <span className="text-zinc-500">(saved)</span>}
                </label>
                <KitInput
                  type="password"
                  value={slackBotToken}
                  onChange={(e) => setSlackBotToken(e.target.value)}
                  placeholder={cfg.hasSlackBotToken ? '••••••••' : 'xoxb-...'}
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  Signing Secret {cfg.hasSlackSigningSecret && <span className="text-zinc-500">(saved)</span>}
                </label>
                <KitInput
                  type="password"
                  value={slackSigningSecret}
                  onChange={(e) => setSlackSigningSecret(e.target.value)}
                  placeholder={cfg.hasSlackSigningSecret ? '••••••••' : 'Slack signing secret'}
                  disabled={!canAdminister || saving}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  High-Risk / Destructive Channel ID <span className="text-zinc-500">(optional)</span>
                </label>
                <KitInput
                  value={cfg.slackHighRiskChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, slackHighRiskChannelId: e.target.value } : c))}
                  placeholder="e.g. C0PROD123 (defaults to main channel)"
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  Autonomy / Health Channel ID <span className="text-zinc-500">(optional)</span>
                </label>
                <KitInput
                  value={cfg.slackAutonomyChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, slackAutonomyChannelId: e.target.value } : c))}
                  placeholder="e.g. C0ALERTS456 (defaults to main channel)"
                  disabled={!canAdminister || saving}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[12px] text-zinc-400">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2 font-mono">
                  <span className="text-zinc-500">Interactivity URL:</span>
                  <code className="rounded bg-white/[0.04] px-2 py-0.5 text-zinc-300">{slackCallbackUrl}</code>
                  <button
                    type="button"
                    onClick={() => copyUrl('slack', slackCallbackUrl)}
                    className="text-zinc-400 hover:text-zinc-200"
                    aria-label="Copy Slack Interactivity URL"
                  >
                    {copied === 'slack' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setSlackHelpOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[12px] text-zinc-400 hover:text-zinc-200"
                >
                  <HelpCircle className="h-3.5 w-3.5" />
                  <span>Setup instructions</span>
                  {slackHelpOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>
              </div>
              {canAdminister && cfg.hasSlackBotToken && cfg.slackChannelId && (
                <KitButton
                  size="sm"
                  icon={Send}
                  loading={testing === 'slack'}
                  onClick={() => void sendTest('slack')}
                >
                  Send test card
                </KitButton>
              )}
            </div>

            {slackHelpOpen && (
              <div className="rounded-[7px] border border-white/[0.06] bg-[#08090a] p-3.5 text-[12.5px] leading-[19px] text-zinc-400">
                <ol className="list-decimal space-y-1.5 pl-4">
                  <li>
                    Open{' '}
                    <a
                      href="https://api.slack.com/apps"
                      target="_blank"
                      rel="noreferrer"
                      className="text-zinc-200 underline decoration-white/20 underline-offset-2 hover:text-white"
                    >
                      Slack API Apps
                    </a>{' '}
                    and create an app from scratch.
                  </li>
                  <li>
                    Under <strong className="text-zinc-200">OAuth &amp; Permissions → Bot Token Scopes</strong>, add{' '}
                    <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">chat:write</code> and{' '}
                    <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">users:read.email</code>, then install the app and copy the <strong className="text-zinc-200">Bot User OAuth Token</strong> (<code className="text-[11.5px] text-zinc-300">xoxb-...</code>).
                  </li>
                  <li>
                    Copy the <strong className="text-zinc-200">Signing Secret</strong> from <strong className="text-zinc-200">Basic Information → App Credentials</strong>.
                  </li>
                  <li>
                    Invite the bot to your channel (<code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">/invite @YourBot</code>), copy the <strong className="text-zinc-200">Channel ID</strong>, paste all fields above, and click <strong className="text-zinc-200">Save channels</strong>.
                  </li>
                  <li>
                    In Slack <strong className="text-zinc-200">Interactivity &amp; Shortcuts</strong>, turn Interactivity <strong className="text-zinc-200">ON</strong> and paste the <strong className="text-zinc-200">Interactivity URL</strong> above.
                  </li>
                </ol>
              </div>
            )}
          </div>

          {/* Discord */}
          <div className="space-y-3 px-4 py-4 sm:px-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-[13.5px] font-medium text-zinc-100">Discord interactive approvals</h3>
                <p className="text-[12.5px] text-zinc-400">
                  Posts rich embeds with Ed25519-verified Approve &amp; Run / Dismiss buttons.
                </p>
              </div>
              <KitSwitch
                checked={cfg.discordEnabled}
                onChange={(v) => setCfg((c) => (c ? { ...c, discordEnabled: v } : c))}
                disabled={!canAdminister || saving}
                label="Discord interactive approvals"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">Channel ID</label>
                <KitInput
                  value={cfg.discordChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, discordChannelId: e.target.value } : c))}
                  placeholder="123456789012345678"
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  Bot Token {cfg.hasDiscordBotToken && <span className="text-zinc-500">(saved)</span>}
                </label>
                <KitInput
                  type="password"
                  value={discordBotToken}
                  onChange={(e) => setDiscordBotToken(e.target.value)}
                  placeholder={cfg.hasDiscordBotToken ? '••••••••' : 'Discord bot token'}
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">Application Public Key (Ed25519)</label>
                <KitInput
                  value={cfg.discordPublicKey}
                  onChange={(e) => setCfg((c) => (c ? { ...c, discordPublicKey: e.target.value } : c))}
                  placeholder="64-char hex public key"
                  disabled={!canAdminister || saving}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  High-Risk / Destructive Channel ID <span className="text-zinc-500">(optional)</span>
                </label>
                <KitInput
                  value={cfg.discordHighRiskChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, discordHighRiskChannelId: e.target.value } : c))}
                  placeholder="Defaults to main channel"
                  disabled={!canAdminister || saving}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-zinc-400">
                  Autonomy / Health Channel ID <span className="text-zinc-500">(optional)</span>
                </label>
                <KitInput
                  value={cfg.discordAutonomyChannelId}
                  onChange={(e) => setCfg((c) => (c ? { ...c, discordAutonomyChannelId: e.target.value } : c))}
                  placeholder="Defaults to main channel"
                  disabled={!canAdminister || saving}
                />
              </div>
            </div>

            {/* Discord User ID -> Backenly Email Mapping */}
            <div className="rounded-[7px] border border-white/[0.06] bg-[#08090a] p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[12px] font-medium text-zinc-300">
                  Discord User Mapping <span className="font-normal text-zinc-500">(Discord User ID → Backenly Email)</span>
                </span>
              </div>
              {Object.entries(cfg.discordUserMap || {}).length > 0 && (
                <div className="mb-2.5 space-y-1.5">
                  {Object.entries(cfg.discordUserMap).map(([discordId, email]) => (
                    <div key={discordId} className="flex items-center justify-between gap-2 text-[12px]">
                      <div className="flex items-center gap-2 font-mono text-zinc-300">
                        <span>{discordId}</span>
                        <span className="text-zinc-500">→</span>
                        <span>{email}</span>
                      </div>
                      {canAdminister && (
                        <button
                          type="button"
                          onClick={() =>
                            setCfg((c) => {
                              if (!c) return c
                              const next = { ...c.discordUserMap }
                              delete next[discordId]
                              return { ...c, discordUserMap: next }
                            })
                          }
                          className="text-zinc-500 hover:text-rose-400"
                          aria-label={`Remove ${discordId}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {canAdminister && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-[180px]">
                    <KitInput
                      value={newDiscordId}
                      onChange={(e) => setNewDiscordId(e.target.value)}
                      placeholder="Discord User ID"
                      disabled={saving}
                    />
                  </div>
                  <div className="min-w-[200px] flex-1">
                    <KitInput
                      value={newDiscordEmail}
                      onChange={(e) => setNewDiscordEmail(e.target.value)}
                      placeholder="Backenly admin email"
                      disabled={saving}
                    />
                  </div>
                  <KitButton
                    size="sm"
                    icon={Plus}
                    disabled={!newDiscordId.trim() || !newDiscordEmail.trim() || saving}
                    onClick={() => {
                      const id = newDiscordId.trim()
                      const mail = newDiscordEmail.trim().toLowerCase()
                      if (!id || !mail) return
                      setCfg((c) =>
                        c ? { ...c, discordUserMap: { ...(c.discordUserMap || {}), [id]: mail } } : c,
                      )
                      setNewDiscordId('')
                      setNewDiscordEmail('')
                    }}
                  >
                    Add
                  </KitButton>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[12px] text-zinc-400">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2 font-mono">
                  <span className="text-zinc-500">Interactions URL:</span>
                  <code className="rounded bg-white/[0.04] px-2 py-0.5 text-zinc-300">{discordCallbackUrl}</code>
                  <button
                    type="button"
                    onClick={() => copyUrl('discord', discordCallbackUrl)}
                    className="text-zinc-400 hover:text-zinc-200"
                    aria-label="Copy Discord Interactions URL"
                  >
                    {copied === 'discord' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setDiscordHelpOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[12px] text-zinc-400 hover:text-zinc-200"
                >
                  <HelpCircle className="h-3.5 w-3.5" />
                  <span>Setup instructions</span>
                  {discordHelpOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>
              </div>
              {canAdminister && cfg.hasDiscordBotToken && cfg.discordChannelId && (
                <KitButton
                  size="sm"
                  icon={Send}
                  loading={testing === 'discord'}
                  onClick={() => void sendTest('discord')}
                >
                  Send test card
                </KitButton>
              )}
            </div>

            {discordHelpOpen && (
              <div className="rounded-[7px] border border-white/[0.06] bg-[#08090a] p-3.5 text-[12.5px] leading-[19px] text-zinc-400">
                <ol className="list-decimal space-y-1.5 pl-4">
                  <li>
                    Open the{' '}
                    <a
                      href="https://discord.com/developers/applications"
                      target="_blank"
                      rel="noreferrer"
                      className="text-zinc-200 underline decoration-white/20 underline-offset-2 hover:text-white"
                    >
                      Discord Developer Portal
                    </a>
                    , create an application, and copy its <strong className="text-zinc-200">Public Key</strong> from <strong className="text-zinc-200">General Information</strong>.
                  </li>
                  <li>
                    Go to <strong className="text-zinc-200">Bot</strong> and copy the <strong className="text-zinc-200">Bot Token</strong>.
                  </li>
                  <li>
                    Go to <strong className="text-zinc-200">OAuth2 → URL Generator</strong>, check <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">bot</code> with <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">View Channels</code>, <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">Send Messages</code>, and <code className="rounded bg-white/[0.05] px-1 text-[11.5px] text-zinc-200">Embed Links</code>, and invite the bot to your server.
                  </li>
                  <li>
                    In Discord (<strong className="text-zinc-200">User Settings → Advanced → Developer Mode</strong>), right-click your target <strong className="text-zinc-200">text channel</strong> (not the server icon) → <strong className="text-zinc-200">Copy Channel ID</strong>.
                  </li>
                  <li>
                    Paste the Channel ID, Bot Token, and Public Key above, toggle Discord <strong className="text-zinc-200">ON</strong>, and click <strong className="text-zinc-200">Save channels</strong> <em>first</em>.
                  </li>
                  <li>
                    Paste the <strong className="text-zinc-200">Interactions URL</strong> above into <strong className="text-zinc-200">General Information → Interactions Endpoint URL</strong> in Discord and save, then click <strong className="text-zinc-200">Send test card</strong>.
                  </li>
                </ol>
              </div>
            )}
          </div>

          {/* Production alerts & digest */}
          <div className="space-y-4 px-4 py-4 sm:px-5">
            <div>
              <p className="text-[13.5px] font-medium text-zinc-100">Production alerts &amp; digest</p>
              <p className="text-[12.5px] text-zinc-500">
                Route live runtime notices and scheduled summaries to your connected Slack / Discord bots.
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                <div>
                  <p className="text-[12.5px] font-medium text-zinc-200">Quota warnings</p>
                  <p className="text-[11.5px] text-zinc-500">Alert at 80% / 100% of monthly limits</p>
                </div>
                <div className="flex items-center gap-2">
                  {canAdminister && (
                    <KitButton
                      size="sm"
                      loading={simulating === 'simulate_quota'}
                      disabled={!cfg.slackEnabled && !cfg.discordEnabled}
                      onClick={() => void runSimulation('simulate_quota', 'Quota warning simulation')}
                    >
                      Simulate
                    </KitButton>
                  )}
                  <KitSwitch
                    label="Quota warnings"
                    checked={cfg.alertQuotaWarnings}
                    onChange={(v) => setCfg((c) => (c ? { ...c, alertQuotaWarnings: v } : c))}
                    disabled={!canAdminister}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                <div>
                  <p className="text-[12.5px] font-medium text-zinc-200">Deploy notifications</p>
                  <p className="text-[11.5px] text-zinc-500">Post when a new production version publishes</p>
                </div>
                <div className="flex items-center gap-2">
                  {canAdminister && (
                    <KitButton
                      size="sm"
                      loading={simulating === 'simulate_deploy'}
                      disabled={!cfg.slackEnabled && !cfg.discordEnabled}
                      onClick={() => void runSimulation('simulate_deploy', 'Deploy alert simulation')}
                    >
                      Simulate
                    </KitButton>
                  )}
                  <KitSwitch
                    label="Deploy notifications"
                    checked={cfg.alertDeploys}
                    onChange={(v) => setCfg((c) => (c ? { ...c, alertDeploys: v } : c))}
                    disabled={!canAdminister}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                <div>
                  <p className="text-[12.5px] font-medium text-zinc-200">Error / 5xx spikes</p>
                  <p className="text-[11.5px] text-zinc-500">Alert with a Handover to Agent button</p>
                </div>
                <div className="flex items-center gap-2">
                  {canAdminister && (
                    <KitButton
                      size="sm"
                      loading={simulating === 'simulate_error_spike'}
                      disabled={!cfg.slackEnabled && !cfg.discordEnabled}
                      onClick={() => void runSimulation('simulate_error_spike', '5xx spike simulation')}
                    >
                      Simulate
                    </KitButton>
                  )}
                  <KitSwitch
                    label="Error / 5xx spikes"
                    checked={cfg.alertErrorSpikes}
                    onChange={(v) => setCfg((c) => (c ? { ...c, alertErrorSpikes: v } : c))}
                    disabled={!canAdminister}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                <div>
                  <p className="text-[12.5px] font-medium text-zinc-200">Summary digest</p>
                  <p className="text-[11.5px] text-zinc-500">Changes, deploys &amp; zero-incident streak</p>
                </div>
                <KitSwitch
                  label="Summary digest"
                  checked={cfg.digestEnabled}
                  onChange={(v) => setCfg((c) => (c ? { ...c, digestEnabled: v } : c))}
                  disabled={!canAdminister}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-[12.5px] text-zinc-300">Digest frequency</span>
                <div className="inline-flex rounded-md border border-white/[0.1] bg-zinc-900 p-0.5">
                  <button
                    type="button"
                    disabled={!canAdminister}
                    onClick={() => setCfg((c) => (c ? { ...c, digestFrequency: 'weekly' } : c))}
                    className={`rounded px-2.5 py-1 text-[12px] font-medium transition ${
                      cfg.digestFrequency === 'weekly'
                        ? 'bg-violet-600 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Weekly (default)
                  </button>
                  <button
                    type="button"
                    disabled={!canAdminister}
                    onClick={() => setCfg((c) => (c ? { ...c, digestFrequency: 'daily' } : c))}
                    className={`rounded px-2.5 py-1 text-[12px] font-medium transition ${
                      cfg.digestFrequency === 'daily'
                        ? 'bg-violet-600 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Daily
                  </button>
                </div>
                {cfg.lastDigestSentAt && (
                  <span className="text-[11.5px] text-zinc-500">
                    Last sent {new Date(cfg.lastDigestSentAt).toLocaleDateString()}
                  </span>
                )}
              </div>
              {canAdminister && (
                <KitButton
                  size="sm"
                  loading={simulating === 'send_digest'}
                  disabled={!cfg.slackEnabled && !cfg.discordEnabled}
                  onClick={() => void runSimulation('send_digest', 'Digest')}
                >
                  <Send className="h-3.5 w-3.5" /> Simulate digest
                </KitButton>
              )}
            </div>
          </div>

          {/* Footer / Save */}
          {cfg.lastTestAction && (
            <div className="border-t border-white/[0.06] bg-white/[0.02] px-4 py-2.5 text-[12.5px] sm:px-5">
              <span className={cfg.lastTestAction.decision === 'approve' ? 'text-emerald-400' : 'text-zinc-300'}>
                {cfg.lastTestAction.decision === 'approve' ? '✓' : '✕'} Callback received from{' '}
                <strong className="capitalize">{cfg.lastTestAction.channel}</strong>:{' '}
                <strong>{cfg.lastTestAction.decision === 'approve' ? 'Approve & Run' : 'Dismiss'}</strong> by{' '}
                <span className="font-mono">{cfg.lastTestAction.actor}</span> at{' '}
                {new Date(cfg.lastTestAction.at).toLocaleTimeString()}
              </span>
            </div>
          )}
          {canAdminister && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5">
              <div className="text-[12.5px]">
                {error && <RefusedLine>{error}</RefusedLine>}
                {status && <span className="text-emerald-400">{status}</span>}
              </div>
              <KitButton variant="primary" loading={saving} onClick={() => void save()}>
                Save channels
              </KitButton>
            </div>
          )}
        </div>
      </Panel>
    </Section>
  )
}
