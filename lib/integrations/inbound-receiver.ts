/**
 * Where a provider sends a project's inbound webhooks, what the agent is told
 * about it, and the addresses a signed request may have been signed for.
 *
 * The receiver is app/api/v1/[projectId]/webhooks/[integration]/route.ts,
 * served at the project's API address: home's public origin, or the address of
 * the project's region, where only that region's service answers for it
 * (lib/data-plane/regional.ts). The connect step used to give a relative path
 * and tell the agent to configure it for any provider, including ones whose
 * signatures the receiver could not check.
 */

import { projectApiOrigin } from '@/lib/data-plane/regional'
import { resolvePublicBaseUrl, type RequestLike } from '@/lib/services/public-url'

/** The origin a project's API, and so its webhook receiver, is called at. */
export async function receiverOrigin(projectId: string): Promise<string> {
  const home = resolvePublicBaseUrl({ headers: new Headers() })
  return projectApiOrigin(projectId, home).catch(() => home)
}

export function receiverUrl(origin: string, projectId: string, integration: string): string {
  return `${origin.replace(/\/+$/, '')}/api/v1/${projectId}/webhooks/${integration}`
}

/** The project's receiver for one provider. */
export async function inboundWebhookUrl(projectId: string, integration: string): Promise<string> {
  return receiverUrl(await receiverOrigin(projectId), projectId, integration)
}

/**
 * What the connect step says about receiving this provider's webhooks, given
 * whether a signing secret came with the key: where the receiver is and how
 * its requests are checked, or nothing when there is nothing to set up.
 * Stripe without its secret is said by the caller, which says what is off.
 */
export async function receiverInstructions(
  projectId: string,
  integrationId: string,
  options: { secretGiven: boolean },
): Promise<string> {
  const id = integrationId.toLowerCase()
  if (id === 'stripe') {
    if (!options.secretGiven) return ''
    const url = await inboundWebhookUrl(projectId, id)
    return `\n\nWebhook receiver: \`${url}\`, the endpoint in the Stripe dashboard this signing secret belongs to. Each event is checked against it.`
  }
  if (id === 'resend') {
    const url = await inboundWebhookUrl(projectId, id)
    return options.secretGiven
      ? `\n\nWebhook receiver: \`${url}\`. Add it in the Resend dashboard (Webhooks) as the endpoint this signing secret belongs to. Each event's Svix signature is checked against the secret.`
      : `\n\nTo receive Resend's delivery events, add \`${url}\` in the Resend dashboard (Webhooks) and connect again with the endpoint's signing secret as \`webhookSecret\` (whsec_…). Until then the receiver refuses them.`
  }
  if (id === 'twilio') {
    const url = await inboundWebhookUrl(projectId, id)
    return (
      `\n\nWebhook receiver: \`${url}\`. Set it as the number's webhook (HTTP POST) in the Twilio Console to run on_webhook functions on incoming messages and status callbacks. ` +
      'Each request is checked against the auth token in this credential. Twilio\'s signature carries no time, so a function should treat MessageSid (CallSid for calls) as the request\'s identity and skip one it has already handled.'
    )
  }
  if (!options.secretGiven) return ''
  const url = await inboundWebhookUrl(projectId, id)
  return (
    `\n\nWebhook receiver: \`${url}\`. It accepts a request whose X-Webhook-Signature is \`sha256=\` and the hex HMAC-SHA256 of the raw body, keyed with this secret. ` +
    `Point ${integrationId} at it only if it signs its requests that way.`
  )
}

/**
 * The URLs a provider may have signed this request for: the project's public
 * addresses, the address a proxy says it was called at, and the request's own
 * URL (a server with no proxy in front), each with this request's path and
 * query. In production the request arrives through the runtime, which calls
 * this route at an internal address, so its own URL is never the one signed.
 */
export async function signedUrlCandidates(request: RequestLike & { url: string }, projectId: string): Promise<string[]> {
  const own = new URL(request.url)
  const pathAndQuery = `${own.pathname}${own.search}`
  const origins = new Set<string>()
  const home = resolvePublicBaseUrl(request)
  origins.add(home)
  const regional = await projectApiOrigin(projectId, home).catch(() => null)
  if (regional) origins.add(regional)
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
  if (forwardedHost) {
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https'
    origins.add(`${proto}://${forwardedHost}`)
  }
  origins.add(own.origin)
  return [...origins].map((origin) => `${origin.replace(/\/+$/, '')}${pathAndQuery}`)
}
