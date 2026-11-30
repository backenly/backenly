'use client'

import { useState, useEffect, Suspense } from 'react'
import Link from 'next/link'
import { Icon } from '@iconify/react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  checkSignupEmailEligibility,
  SIGNUP_EMAIL_REJECTION_MESSAGE,
} from '@/lib/auth/signup-email-eligibility'
import {
  AuthRequestError,
  getRegistrationRequirements,
  register,
  resendSignupCode,
  verifySignupCode,
} from '@/lib/api/auth'
import { CODE_LENGTH, CodeField, ResendCodeButton, useCooldown } from '@/components/site/EmailCodeFields'
import { PASSWORD_MIN_LENGTH, PASSWORD_POLICY_HINT, validatePasswordStrength } from '@/lib/auth/password-policy'
import { useUserSession } from '@/lib/hooks/useUserSession'
import { returnPathFrom } from '@/lib/auth/return-path'
import { registerSiteIcons } from '@/lib/icons/registry'
import {
  AuthChrome,
  AuthCard,
  OAuthButton,
  Divider,
  FieldLabel,
  FieldInput,
  PrimaryButton,
  GoogleSvg,
} from '@/components/site/AuthShell'
import { GoogleOneTap } from '@/components/auth/GoogleOneTap'
import { TurnstileWidget, isTurnstileEnabled, resetTurnstile } from '@/components/site/TurnstileWidget'
import { track } from '@/lib/product-analytics/client'
import { failureOf } from '@/lib/product-analytics/failure'

registerSiteIcons()

// useSearchParams() forces a client-side-render bailout, so the reader must sit
// inside a Suspense boundary or `next build` fails prerendering this route.
export default function SignupPage() {
  return (
    <Suspense
      fallback={
        <AuthChrome>
          <AuthCard title="Create your account" subtitle="One free project, kept permanently. No credit card.">
            <div className="h-24" />
          </AuthCard>
        </AuthChrome>
      }
    >
      <SignupForm />
    </Suspense>
  )
}

function SignupForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<{ email?: string; password?: string; setupToken?: string; form?: string }>({})
  // Set once the server has mailed a code. No account exists until it is
  // entered, so this step is where signup actually finishes.
  const [pendingEmail, setPendingEmail] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState<string | null>(null)
  const [codeNotice, setCodeNotice] = useState<string | null>(null)
  const [isVerifying, setIsVerifying] = useState(false)
  const [isResending, setIsResending] = useState(false)
  const [resendIn, setResendIn] = useCooldown(0)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // The installer prints a claim link carrying the token. Read once, at first
  // render, so the form opens already filled in.
  const [claimLinkToken] = useState(() => searchParams.get('setup_token')?.trim() || '')
  const [oauthProviders, setOauthProviders] = useState<{ google: boolean; github: boolean } | null>(null)
  const [refCode, setRefCode] = useState<string | null>(null)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  // A self-hosted deployment is claimed by the first account that presents the
  // token `npm run selfhost` printed. The register route refuses a first signup
  // without it, so the form has to be able to send it.
  const [setupTokenRequired, setSetupTokenRequired] = useState(!!claimLinkToken)
  const [setupToken, setSetupToken] = useState(claimLinkToken)

  // Honor ?redirect= (e.g. an org-invite accept page): a path on this site
  // only, the same rule as sign-in (lib/auth/return-path.ts); anything else, /app.
  const redirectUrl = returnPathFrom(searchParams.get('redirect'))
  const { isLoggedIn } = useUserSession({ confirmSignedIn: true })

  useEffect(() => {
    if (isLoggedIn) {
      router.replace(redirectUrl)
    }
  }, [isLoggedIn, redirectUrl, router])

  useEffect(() => {
    fetch('/api/auth/platform-providers')
      .then((res) => res.json())
      .then((data) => setOauthProviders(data))
      .catch(() => setOauthProviders({ google: false, github: false }))
  }, [])

  useEffect(() => {
    getRegistrationRequirements()
      .then((r) => { if (r.setupTokenRequired) setSetupTokenRequired(true) })
      // Unanswerable is not "not required": the first refusal reveals the field.
      .catch(() => {})
  }, [])

  // Then drop the claim link's token from the address bar, so it does not sit
  // in history or on a shared screen.
  useEffect(() => {
    if (!searchParams.get('setup_token')) return
    const rest = new URLSearchParams(searchParams.toString())
    rest.delete('setup_token')
    const query = rest.toString()
    router.replace(query ? `/auth/signup?${query}` : '/auth/signup', { scroll: false })
  }, [searchParams, router])

  // Capture ?ref= once: remember it for the email form AND drop a cookie so it
  // survives the OAuth round-trip (the register route + OAuth callbacks read it).
  useEffect(() => {
    const ref = searchParams.get('ref')
    if (ref && /^[A-Za-z0-9]{5,12}$/.test(ref)) {
      const code = ref.toUpperCase()
      setRefCode(code)
      document.cookie = `backenly_ref=${code}; path=/; max-age=2592000; samesite=lax`
    }
  }, [searchParams])

  const validateEmail = (val: string) => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!val) return 'Email is required'
    if (!emailRegex.test(val)) return 'Please enter a valid email address'
    const eligibility = checkSignupEmailEligibility(val)
    if (!eligibility.ok) return eligibility.reason || SIGNUP_EMAIL_REJECTION_MESSAGE
    return null
  }

  const validatePassword = (val: string) => {
    if (!val) return 'Password is required'
    const strength = validatePasswordStrength(val)
    return strength.valid ? null : strength.message || 'Choose a stronger password'
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const emailError = validateEmail(email)
    const passwordError = validatePassword(password)
    const setupTokenError =
      setupTokenRequired && !setupToken.trim()
        ? 'Paste the setup token printed by npm run selfhost.'
        : null
    if (emailError || passwordError || setupTokenError) {
      setErrors({
        email: emailError || undefined,
        password: passwordError || undefined,
        setupToken: setupTokenError || undefined,
      })
      // Which check stopped them, never what they typed.
      track('Signup Failed', {
        method: 'email',
        step: 'form',
        reason: 'invalid_input',
        code: emailError ? 'invalid_email' : passwordError ? 'weak_password' : 'missing_setup_token',
      })
      return
    }
    // Turnstile issues single-use tokens, so a failed submit must not be
    // retried with the same one — the server would reject it as a duplicate.
    // Said under the check, where the form's own errors appear, not on the
    // email field: it outlined a valid address in red and pointed "below" to
    // a check further down (production QA, 2026-11-09).
    if (isTurnstileEnabled && !turnstileToken) {
      setErrors({ form: 'Complete the verification check above to create your account.' })
      track('Signup Failed', { method: 'email', step: 'form', reason: 'challenge_failed', code: 'challenge_incomplete' })
      return
    }
    setErrors({})
    setIsSubmitting(true)
    track('Signup Started', { method: 'email' })
    try {
      const result = await register({
        email,
        password,
        ...(refCode ? { ref: refCode } : {}),
        ...(turnstileToken ? { turnstileToken } : {}),
        ...(setupTokenRequired && setupToken.trim() ? { setupToken: setupToken.trim() } : {}),
      })
      if (result.status === 'verification_required') {
        setPendingEmail(result.email)
        setCode('')
        setCodeError(null)
        setCodeNotice(null)
        setResendIn(result.resendAfterSec)
        setIsSubmitting(false)
        track('Signup Code Sent', { resend: false })
        return
      }
      track('Signup Completed', { method: 'email' })
      router.push(redirectUrl)
    } catch (error) {
      track('Signup Failed', { method: 'email', step: 'form', ...failureOf(error) })
      if (error instanceof AuthRequestError && error.code === 'SETUP_TOKEN_REJECTED') {
        // Also the fallback when the requirements could not be read up front.
        setSetupTokenRequired(true)
        setErrors({ setupToken: error.message })
      } else if (error instanceof AuthRequestError && error.code === 'EMAIL_DELIVERY_UNAVAILABLE') {
        setErrors({ form: error.message })
      } else {
        setErrors({ password: error instanceof Error ? error.message : 'Registration failed' })
      }
      setIsSubmitting(false)
      setTurnstileToken(null)
      resetTurnstile()
    }
  }

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pendingEmail) return
    if (code.length !== CODE_LENGTH) {
      setCodeError(`Enter the ${CODE_LENGTH}-digit code from the email.`)
      track('Signup Failed', { method: 'email', step: 'code', reason: 'invalid_input', code: 'code_length' })
      return
    }
    setCodeError(null)
    setIsVerifying(true)
    try {
      await verifySignupCode(pendingEmail, code)
      track('Signup Completed', { method: 'email' })
      router.push(redirectUrl)
    } catch (error) {
      track('Signup Failed', { method: 'email', step: 'code', ...failureOf(error) })
      setCodeError(error instanceof Error ? error.message : 'Verification failed')
      setIsVerifying(false)
    }
  }

  const handleResend = async () => {
    if (!pendingEmail) return
    setIsResending(true)
    setCodeError(null)
    setCodeNotice(null)
    try {
      const r = await resendSignupCode(pendingEmail)
      track('Signup Code Sent', { resend: true })
      setResendIn(r.resendAfterSec)
      setCode('')
      setCodeNotice(`A new code is on its way to ${pendingEmail}.`)
    } catch (error) {
      setCodeError(error instanceof Error ? error.message : 'Could not send a new code')
    } finally {
      setIsResending(false)
    }
  }

  // Back to the form, keeping what was typed. The pending signup is replaced
  // by the next submit, so nothing about the abandoned one lingers.
  const startOver = () => {
    setPendingEmail(null)
    setCode('')
    setCodeError(null)
    setCodeNotice(null)
    setTurnstileToken(null)
    resetTurnstile()
  }

  if (isLoggedIn) {
    return (
      <AuthChrome>
        <AuthCard
          title="Already signed in"
          subtitle="Redirecting to your projects..."
        >
          <div className="flex h-24 items-center justify-center">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-white" />
          </div>
        </AuthCard>
      </AuthChrome>
    )
  }

  if (pendingEmail) {
    return (
      <AuthChrome>
        <AuthCard
          title="Enter your code"
          subtitle={`We sent a ${CODE_LENGTH}-digit code to ${pendingEmail}. It expires in 10 minutes.`}
        >
          <form onSubmit={handleVerify} className="flex flex-col gap-4 mb-5">
            <CodeField value={code} onChange={setCode} disabled={isVerifying} error={codeError || undefined} />

            {codeNotice && !codeError && (
              <p className="text-[11px] text-emerald-300">{codeNotice}</p>
            )}

            <PrimaryButton type="submit" disabled={isVerifying} loading={isVerifying}>
              {isVerifying ? 'Creating account…' : 'Verify and create account'}
            </PrimaryButton>
          </form>

          <div className="flex items-center justify-between gap-3">
            <ResendCodeButton secondsLeft={resendIn} sending={isResending} onResend={handleResend} />
            <button
              type="button"
              onClick={startOver}
              className="text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              Use a different email
            </button>
          </div>

          <p className="mt-6 text-[11px] leading-relaxed text-zinc-500">
            No email? Check your spam folder. If this address already has an account, we sent a note
            saying so instead, and you can{' '}
            <Link href="/auth/login" className="text-zinc-300 hover:text-white">sign in</Link> or{' '}
            <Link
              href={`/auth/forgot-password?email=${encodeURIComponent(pendingEmail)}`}
              className="text-zinc-300 hover:text-white"
            >
              reset your password
            </Link>
            .
          </p>
        </AuthCard>

        </AuthChrome>
    )
  }

  return (
    <AuthChrome>
      <GoogleOneTap context="signup" />
      <AuthCard title="Create your account" subtitle="One free project, kept permanently. No credit card.">
        {refCode && (
          <div className="mb-5 flex items-center gap-2 rounded-lg border border-white/[0.14] bg-white/[0.05] px-3 py-2.5 text-[12px] text-violet-100">
            <Icon icon="solar:gift-linear" width={16} className="text-violet-300 shrink-0" />
            <span>You were invited — <span className="font-medium text-white">+200 bonus credits</span> land on your first sign-in.</span>
          </div>
        )}
        {/* The form is on screen straight away (site-wide pass, 2026-11-15); a provider's button sits above it only when that provider is configured. */}
        {(oauthProviders?.google || oauthProviders?.github) && (
          <>
              <div className={`grid gap-3 ${oauthProviders?.google && oauthProviders?.github ? 'grid-cols-2' : 'grid-cols-1'}`}>
                {oauthProviders?.google && (
                  <OAuthButton
                    onClick={() => {
                      track('Signup Started', { method: 'google' })
                      window.location.href = `/api/auth/platform-google?redirect=${encodeURIComponent(redirectUrl)}`
                    }}
                    variant="light"
                  >
                    <GoogleSvg />
                    <span className="sr-only">Sign up with </span>Google
                  </OAuthButton>
                )}
                {oauthProviders?.github && (
                  <OAuthButton
                    onClick={() => {
                      track('Signup Started', { method: 'github' })
                      window.location.href = `/api/auth/platform-github?redirect=${encodeURIComponent(redirectUrl)}`
                    }}
                    variant="dark"
                  >
                    <Icon icon="ri:github-fill" width={18} className="text-zinc-100" />
                    <span className="sr-only">Sign up with </span>GitHub
                  </OAuthButton>
                )}
              </div>
            <Divider label="or" />
          </>
        )}

            <form onSubmit={handleSubmit} className="flex flex-col gap-4 mb-5">
              <FieldLabel htmlFor="email">Email address</FieldLabel>
              <FieldInput
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                disabled={isSubmitting}
                error={errors.email}
              />

              <FieldLabel htmlFor="password">Password</FieldLabel>
              <FieldInput
                id="password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={`At least ${PASSWORD_MIN_LENGTH} characters`}
                disabled={isSubmitting}
                error={errors.password}
                helper={errors.password ? undefined : PASSWORD_POLICY_HINT}
                trailing={
                  <button
                    type="button"
                    onClick={() => setShowPassword((s) => !s)}
                    className="rounded-sm text-zinc-400 transition-colors hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    <Icon icon={showPassword ? 'ri:eye-off-line' : 'ri:eye-line'} width={16} />
                  </button>
                }
              />

              {setupTokenRequired && (
                <>
                  <FieldLabel htmlFor="setupToken">Setup token</FieldLabel>
                  <FieldInput
                    id="setupToken"
                    type="text"
                    value={setupToken}
                    onChange={(e) => setSetupToken(e.target.value)}
                    placeholder="Printed by npm run selfhost"
                    disabled={isSubmitting}
                    error={errors.setupToken}
                    helper={
                      errors.setupToken
                        ? undefined
                        : 'Claims this self-hosted deployment. Also in .env as BACKENLY_SETUP_TOKEN.'
                    }
                  />
                </>
              )}

              <TurnstileWidget onToken={setTurnstileToken} className="mt-1" />

              {errors.form && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] p-3 text-[12px] leading-relaxed text-rose-200">
                  <Icon icon="solar:shield-warning-linear" width={14} className="mt-0.5 shrink-0" />
                  <span>{errors.form}</span>
                </div>
              )}

              <PrimaryButton type="submit" disabled={isSubmitting} loading={isSubmitting}>
                {isSubmitting ? 'Creating account…' : 'Create account'}
              </PrimaryButton>

              <p className="mt-1 text-center text-[12.5px] leading-[1.5] text-faint [text-wrap:balance]">
                By creating an account, you agree to our{' '}
                <Link href="/terms" className="text-zinc-300 underline decoration-white/30 underline-offset-2 hover:text-white hover:decoration-white">
                  Terms
                </Link>{' '}
                and{' '}
                <Link href="/privacy" className="text-zinc-300 underline decoration-white/30 underline-offset-2 hover:text-white hover:decoration-white">
                  Privacy Policy
                </Link>
                .
              </p>
            </form>

        <div className="mt-[24px] border-t border-white/[0.08] pt-[20px] text-center">
          <p className="text-[14px] text-zinc-400">
            Already have an account?{' '}
            <Link
              href={redirectUrl !== '/app' ? `/auth/login?redirect=${encodeURIComponent(redirectUrl)}` : '/auth/login'}
              className="rounded-[3px] font-medium text-white underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              Sign in
            </Link>
          </p>
        </div>
      </AuthCard>

    </AuthChrome>
  )
}
