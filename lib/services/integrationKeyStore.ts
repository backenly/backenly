/**
 * INTEGRATION KEY STORE
 * =====================
 * Secure storage for user-provided API keys (Stripe, OpenAI, Resend, etc.).
 *
 * Keys are encrypted with AES-256-GCM before storage.
 * Only the masked version (first 7 + last 4 chars) is ever returned to the UI.
 * The raw key is only decrypted server-side when actually calling the provider.
 */

import { prisma } from '@/lib/db/prisma'
import { encrypt, decrypt } from '@/lib/services/encryption'
import { maskApiKey, scanForDangerousSecret } from '@/lib/ai/api-key-detector'
import {
  verifyIntegrationKey,
  blocksStorage,
  type VerificationResult,
  type VerificationStatus,
} from '@/lib/integrations/key-verification'
import { twilioCredentialProblem } from '@/lib/integrations/twilio-credential'

export interface KeyVaultStatus {
  integrationId: string
  maskedKey: string
  connectedAt: string
  /**
   * Did the provider confirm the key? Never fold this into a boolean
   * "connected" — `unverifiable` and `unreachable` are real, different states,
   * and a UI that renders them as connected is the bug that let a fabricated
   * Stripe key sit in a project looking healthy.
   */
  verification: VerificationStatus
  verificationDetail?: string
  /** When the provider last confirmed it (null once a check did not), for "Checked 2 h ago". */
  verifiedAt?: string | null
}

/**
 * Env-var names a credential is known by (the console's credential fields and
 * the build runtime's requiredEnvVar), each mapped to the ONE vault id the
 * credential is stored under.
 *
 * The console used to store every key twice: under this id, and again under
 * the lowercased env-var name. The second row listed as a separate "Key
 * Stored" integration, and for Stripe a read-side alias kept the runtime
 * connected after the canonical row was deleted. A credential is one row now,
 * and a lookup by env-var name resolves here instead of needing its own row.
 */
const ENV_VAR_VAULT_IDS: Record<string, string> = {
  stripe_secret_key: 'stripe',
  stripe_webhook_secret: 'stripe_webhook_secret',
  resend_api_key: 'resend',
  sendgrid_api_key: 'sendgrid',
  openai_api_key: 'openai',
  anthropic_api_key: 'anthropic',
  posthog_api_key: 'posthog',
  twilio_credentials: 'twilio',
  onesignal_rest_api_key: 'onesignal',
  onesignal_app_id: 'onesignal_app_id',
  replicate_api_token: 'replicate',
  runwayml_api_secret: 'runway',
  stability_api_key: 'stability',
  google_client_id: 'google',
  google_client_secret: 'google',
  github_client_id: 'github',
  github_client_secret: 'github',
  discord_client_id: 'discord',
  discord_client_secret: 'discord',
  facebook_client_id: 'facebook',
  facebook_client_secret: 'facebook',
}

/** The vault id an env-var name's credential is stored under, if it names one. */
export function vaultIdForEnvVar(envVar: string): string | undefined {
  return ENV_VAR_VAULT_IDS[envVar.toLowerCase()]
}

/** The vault id to read or delete, for a vault id or an env-var name. */
export function canonicalVaultId(integrationId: string): string {
  return vaultIdForEnvVar(integrationId) ?? integrationId
}

/**
 * A row the old double write left under an env-var name. It is never a
 * credential: every one was written beside a canonical row holding the same
 * value, lookups read only that row, listings leave the alias out, and
 * disconnect deletes it. Reading it was what kept Stripe connected after the
 * canonical row was gone.
 */
export function isLegacyAliasVaultId(integrationId: string): boolean {
  const canonical = vaultIdForEnvVar(integrationId)
  return canonical !== undefined && canonical !== integrationId.toLowerCase()
}

function legacyAliasIds(vaultId: string): string[] {
  return Object.keys(ENV_VAR_VAULT_IDS).filter((id) => ENV_VAR_VAULT_IDS[id] === vaultId && id !== vaultId)
}

// ─── Per-integration format validators ────────────────────────────────────────

interface KeyFormatSpec {
  /** Returns true when the key passes format validation */
  valid: (key: string) => boolean
  /** Human-readable hint shown when format check fails */
  hint: string
  /** Returns a warning string when the key is likely a test/sandbox key, null otherwise */
  testModeWarning?: (key: string) => string | null
  /** What exactly is wrong, when there is more than one way to be wrong; shown instead of the hint. */
  problem?: (key: string) => string | null
}

const INTEGRATION_KEY_FORMATS: Record<string, KeyFormatSpec> = {
  stripe: {
    valid: (k) => k.startsWith('sk_live_') || k.startsWith('rk_live_'),
    hint: 'Stripe live secret keys must start with sk_live_. Test keys (sk_test_) only work in Stripe test mode and will silently fail for real payments.',
    testModeWarning: (k) =>
      k.startsWith('sk_test_') || k.startsWith('rk_test_')
        ? 'This is a Stripe TEST mode key. It will be stored, but production payments will fail — replace with your sk_live_ key before going live.'
        : null,
  },
  // Explicit entry so stripe_webhook_secret is not validated against the stripe sk_live_ rule
  stripe_webhook_secret: {
    valid: (k) => k.startsWith('whsec_'),
    hint: 'Stripe webhook signing secrets must start with whsec_. Find yours in the Stripe Dashboard → Webhooks → your endpoint → Signing secret.',
  },
  openai: {
    valid: (k) => k.startsWith('sk-'),
    hint: 'OpenAI API keys must start with sk-',
  },
  anthropic: {
    valid: (k) => k.startsWith('sk-ant-'),
    hint: 'Anthropic API keys must start with sk-ant-. Find yours in the Anthropic Console → API keys.',
  },
  resend: {
    valid: (k) => k.startsWith('re_'),
    hint: 'Resend API keys must start with re_',
  },
  // Explicit entry so resend_webhook_secret is not validated against the resend re_ rule:
  // a Resend endpoint's signing secret is a Svix secret, whsec_ and base64.
  resend_webhook_secret: {
    valid: (k) => /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(k),
    hint: 'Resend webhook signing secrets start with whsec_. Find yours in the Resend dashboard → Webhooks → your endpoint → Signing secret.',
  },
  email_from: {
    valid: (k) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k.trim()),
    hint: 'Sender email must be a valid email address (e.g. noreply@yourdomain.com)',
  },
  posthog: {
    valid: (k) => k.startsWith('phc_'),
    hint: 'PostHog project API keys start with phc_. Find yours in PostHog → Project Settings → Project API key.',
  },
  // The runtime builds ctx.integrations.twilio only from all three parts.
  twilio: {
    valid: (k) => twilioCredentialProblem(k) === null,
    hint: 'Twilio is stored as accountSid:authToken:fromNumber.',
    problem: twilioCredentialProblem,
  },
  // Twilio signs its webhooks with the account's auth token, which the Twilio
  // credential holds, so there is no separate secret to store
  // (app/api/v1/[projectId]/webhooks/[integration]/route.ts).
  twilio_webhook_secret: {
    valid: () => false,
    hint:
      'Twilio signs its requests with your auth token, which the Twilio credential (accountSid:authToken:fromNumber) ' +
      'already holds, so no webhook secret is stored for Twilio. Connect Twilio and point its webhook at the receiver.',
  },
}

function formatProblem(spec: KeyFormatSpec, rawKey: string): string | null {
  if (spec.problem) return spec.problem(rawKey)
  return spec.valid(rawKey) ? null : spec.hint
}

/**
 * Validate a key against its integration's known format requirements.
 * Returns { ok: true } when the key passes (or no format spec exists for this integration).
 * Returns { ok: false, error } when the key fails format validation outright.
 * Returns { ok: true, warning } when the key passes but appears to be test/sandbox mode.
 */
export function validateIntegrationKeyFormat(
  integrationId: string,
  rawKey: string,
): { ok: true; warning?: string } | { ok: false; error: string } {
  const exactId = integrationId.toLowerCase()

  // Check exact integrationId first — compound keys like stripe_webhook_secret have
  // their own format spec and must NOT fall through to the base (stripe) spec, which
  // validates against sk_live_ and would incorrectly reject whsec_ secrets.
  const exactSpec = INTEGRATION_KEY_FORMATS[exactId]
  if (exactSpec) {
    if (exactSpec.testModeWarning) {
      const warn = exactSpec.testModeWarning(rawKey)
      if (warn) return { ok: true, warning: warn }
    }
    const problem = formatProblem(exactSpec, rawKey)
    return problem ? { ok: false, error: problem } : { ok: true }
  }

  // Fall back to normalized baseId (strip _webhook_secret, _api_key suffixes)
  const baseId = exactId.replace(/_(webhook_secret|api_key|secret_key|key)$/i, '')
  const spec = INTEGRATION_KEY_FORMATS[baseId]
  if (!spec) return { ok: true }

  if (spec.testModeWarning) {
    const warn = spec.testModeWarning(rawKey)
    if (warn) return { ok: true, warning: warn }
  }

  const problem = formatProblem(spec, rawKey)
  return problem ? { ok: false, error: problem } : { ok: true }
}

/** Why no key is stored under "email". */
export const EMAIL_IS_NOT_A_KEY =
  'Email is sent through Resend or SendGrid, and functions read only their keys: store the key as "resend" (re_…) ' +
  'or "sendgrid" (SG.…). Nothing reads a key stored as "email".'

/** What the checks a key must pass before it is stored said about it. */
export type IntegrationKeyCheck =
  | { ok: true; vaultId: string; verification: VerificationResult; formatWarning?: string }
  | { ok: false; vaultId: string; error: string; isFormatError?: boolean; isVerificationError?: boolean }

/**
 * The checks a key passes before it is stored, without storing it.
 *
 *   1. dangerous-secret scan — private keys, DB URLs, JWTs never get vaulted;
 *   2. format validation     — wrong provider / wrong mode;
 *   3. LIVE VERIFICATION     — the provider is asked whether the key works.
 *
 * storeIntegrationKey runs exactly these, and the console asks them when a key
 * is entered (POST /api/projects/[id]/credentials/verify), so a key the
 * provider refuses is said before the rest of the form, not after it.
 */
export async function checkIntegrationKey(
  integrationId: string,
  rawKey: string,
  options: { skipVerification?: boolean } = {},
): Promise<IntegrationKeyCheck> {
  // One row per credential: a key offered under an env-var name is checked
  // and stored under the vault id every reader looks up, never beside it.
  const vaultId = canonicalVaultId(integrationId)

  // "email" names what ctx.integrations.email does, not a key: the runtime
  // reads the Resend or SendGrid key for it. A key filed under "email" was
  // reported connected and read by nothing.
  if (vaultId.toLowerCase() === 'email') {
    return { ok: false, vaultId, error: EMAIL_IS_NOT_A_KEY, isFormatError: true }
  }

  // ── Secret scan: block dangerous values before they touch the DB ──────────
  const scan = scanForDangerousSecret(rawKey)
  if (scan.isDangerous) {
    return { ok: false, vaultId, error: scan.warning ?? `Refused to store value that looks like a ${scan.label}` }
  }

  // ── Format validation: reject clearly wrong keys (wrong provider, wrong mode) ──
  const formatCheck = validateIntegrationKeyFormat(vaultId, rawKey)
  if ('error' in formatCheck) {
    return { ok: false, vaultId, error: formatCheck.error, isFormatError: true }
  }

  // ── Live verification: ask the provider ───────────────────────────────────
  // `skipVerification` exists for restore/migration paths that are re-filing a
  // credential already known good. It is NOT a connect-time option.
  const verification = options.skipVerification
    ? { status: 'unchecked' as VerificationStatus, detail: 'Verification skipped (internal re-file).' }
    : await verifyIntegrationKey(vaultId, rawKey)

  if (blocksStorage(verification)) {
    return { ok: false, vaultId, error: verification.detail, isVerificationError: true }
  }

  return {
    ok: true,
    vaultId,
    verification,
    ...('warning' in formatCheck && formatCheck.warning ? { formatWarning: formatCheck.warning } : {}),
  }
}

/**
 * Store or update an integration API key for a project.
 * The raw key is encrypted; only the masked version is persisted in plaintext.
 *
 * Three gates, all of which run before anything touches the DB
 * (checkIntegrationKey): the dangerous-secret scan, format validation, and
 * LIVE VERIFICATION, the provider being asked whether the key works.
 *
 * Gate 3 is the one that was missing. Gates 1 and 2 cannot tell a real
 * `sk_test_…` from a fabricated one with the same prefix, so a made-up
 * credential passed straight through and the project reported `connected`
 * until the first real payment. A key the provider REJECTS is now refused
 * outright: a wrong credential in the vault is worse than an empty slot,
 * because an empty slot is visibly empty.
 *
 * Keys that genuinely cannot be verified (webhook signing secrets, write-only
 * ingest keys) are stored with that state recorded, not laundered into
 * "connected".
 *
 * Throws with `isFormatError` on gate 2 and `isVerificationError` on gate 3 so
 * routes can map them to 422 and say which check failed.
 */
export async function storeIntegrationKey(
  projectId: string,
  integrationId: string,
  rawKey: string,
  options: { skipVerification?: boolean } = {},
): Promise<KeyVaultStatus & { formatWarning?: string }> {
  const check = await checkIntegrationKey(integrationId, rawKey, options)
  if (check.ok === false) {
    // This tsconfig does not narrow on a boolean discriminant.
    const refused = check as Extract<IntegrationKeyCheck, { ok: false }>
    throw Object.assign(new Error(refused.error), {
      ...(refused.isFormatError ? { isFormatError: true } : {}),
      ...(refused.isVerificationError ? { isVerificationError: true } : {}),
    })
  }
  const { vaultId, verification } = check as Extract<IntegrationKeyCheck, { ok: true }>

  const encryptedKey = encrypt(rawKey)
  const maskedKey = maskApiKey(rawKey)
  const verifiedAt = verification.status === 'verified' ? new Date() : null

  // The write alone is one governed change: the provider's verification above
  // runs outside the change lock (lib/changes/resources/integrations.ts).
  const { governedChange } = await import('@/lib/changes/ledger')
  const record = await governedChange(projectId, `Store the ${vaultId} key`, () => prisma.projectIntegrationKey.upsert({
    where: { projectId_integrationId: { projectId, integrationId: vaultId } },
    create: {
      projectId, integrationId: vaultId, encryptedKey, maskedKey,
      verification: verification.status,
      verificationDetail: verification.detail,
      verifiedAt,
    },
    update: {
      encryptedKey, maskedKey, updatedAt: new Date(),
      verification: verification.status,
      verificationDetail: verification.detail,
      verifiedAt,
    },
  }))

  const result: KeyVaultStatus & { formatWarning?: string } = {
    integrationId: vaultId,
    maskedKey: record.maskedKey,
    connectedAt: record.connectedAt.toISOString(),
    verification: verification.status,
    verificationDetail: verification.detail,
  }

  // Surface test-mode warning to callers (e.g. the API route returns it to the UI)
  const { formatWarning } = check as Extract<IntegrationKeyCheck, { ok: true }>
  if (formatWarning) {
    result.formatWarning = formatWarning
  }

  return result
}

/**
 * Retrieve the decrypted raw API key — for server-side provider calls only.
 * Never expose the return value to the client.
 */
export async function getIntegrationKey(
  projectId: string,
  integrationId: string
): Promise<string | null> {
  const record = await prisma.projectIntegrationKey.findUnique({
    where: { projectId_integrationId: { projectId, integrationId: canonicalVaultId(integrationId) } },
  })
  if (!record) return null
  return decrypt(record.encryptedKey)
}

/**
 * List key vault statuses for all integrations in a project.
 * Returns masked keys only — safe to send to the client.
 */
export async function listKeyVaultStatuses(projectId: string): Promise<KeyVaultStatus[]> {
  const records = await prisma.projectIntegrationKey.findMany({
    where: { projectId },
    select: {
      integrationId: true, maskedKey: true, connectedAt: true,
      verification: true, verificationDetail: true, verifiedAt: true,
    },
    orderBy: { connectedAt: 'asc' },
  })

  return records.filter((r) => !isLegacyAliasVaultId(r.integrationId)).map((r) => ({
    integrationId: r.integrationId,
    maskedKey: r.maskedKey,
    connectedAt: r.connectedAt.toISOString(),
    verification: (r.verification ?? 'unchecked') as VerificationStatus,
    verificationDetail: r.verificationDetail ?? undefined,
    verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
  }))
}

/**
 * Re-ask the provider about a credential that is already stored.
 *
 * Verification is a snapshot, not a property: a key revoked in the provider's
 * dashboard yesterday is still marked `verified` here. This is what the
 * integration-health probe and the "Re-check" action call, and it is also the
 * only path that can move a stored key to `rejected` — connect-time refuses
 * those before they land.
 */
export async function recheckIntegrationKey(
  projectId: string,
  integrationId: string,
): Promise<KeyVaultStatus | null> {
  const vaultId = canonicalVaultId(integrationId)
  const raw = await getIntegrationKey(projectId, vaultId)
  if (!raw) return null

  const verification = await verifyIntegrationKey(vaultId, raw)
  // history: a verification result, not configuration
  const record = await prisma.projectIntegrationKey.update({
    where: { projectId_integrationId: { projectId, integrationId: vaultId } },
    data: {
      verification: verification.status,
      verificationDetail: verification.detail,
      verifiedAt: verification.status === 'verified' ? new Date() : null,
    },
    select: { integrationId: true, maskedKey: true, connectedAt: true, verifiedAt: true },
  })

  return {
    integrationId: record.integrationId,
    maskedKey: record.maskedKey,
    connectedAt: record.connectedAt.toISOString(),
    verification: verification.status,
    verificationDetail: verification.detail,
    verifiedAt: record.verifiedAt ? record.verifiedAt.toISOString() : null,
  }
}

/**
 * Check whether a specific integration has a key stored.
 */
export async function hasIntegrationKey(
  projectId: string,
  integrationId: string
): Promise<boolean> {
  const count = await prisma.projectIntegrationKey.count({
    where: { projectId, integrationId: canonicalVaultId(integrationId) },
  })
  return count > 0
}

/**
 * Remove a stored credential: its vault row and any legacy alias rows the old
 * double write left beside it, so nothing can still read it as connected.
 * Returns the number of rows deleted.
 */
export async function removeIntegrationKey(projectId: string, integrationId: string): Promise<number> {
  const vaultId = canonicalVaultId(integrationId)
  const { governedChange } = await import('@/lib/changes/ledger')
  const { count } = await governedChange(projectId, `Remove the ${vaultId} key`, () => prisma.projectIntegrationKey.deleteMany({
    where: {
      projectId,
      // Case-insensitive: older writers filed ids verbatim ("Stripe",
      // "STRIPE_SECRET_KEY"), and those rows are this credential too.
      OR: [vaultId, ...legacyAliasIds(vaultId)].map((id) => ({
        integrationId: { equals: id, mode: 'insensitive' as const },
      })),
    },
  }))
  return count
}
