export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { clientIpFromHeaders } from '@/lib/security/client-ip'
import { sign } from 'jsonwebtoken'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { verifyOAuthState, validateStateProvider } from '@/lib/auth/oauth-state'
import { isSafeRedirect } from '@/lib/auth/safe-redirect'
import { assertSignupAllowed } from '@/lib/platform-controls'
import { githubVerifiedEmail } from '@/lib/auth/oauth/verified-email'
import { providerSignInRefusal } from '@/lib/auth/oauth/second-factor'
import { oauthMayCreateAccount } from '@/lib/auth/setup-token'
import { requireJwtSecret } from '@/lib/auth/jwt-secret'
import { githubProfilePhoto } from '@/lib/auth/oauth/github-photo'
import { recordAvatar } from '@/lib/auth/avatar'

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams
    const code = searchParams.get('code')
    const stateParam = searchParams.get('state')
    const error = searchParams.get('error')

    if (error) {
      logger.error('GitHub OAuth error:', error)
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=oauth_failed`)
    }

    if (!code) {
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=no_code`)
    }

    // ✅ CRITICAL SECURITY: Verify and extract projectId from state BEFORE any user operations
    const state = verifyOAuthState(stateParam)
    if (!state) {
      logger.error('[GitHub OAuth] Invalid or expired state parameter')
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=invalid_state`)
    }

    // Validate this is actually a GitHub OAuth request
    if (!validateStateProvider(state, 'github')) {
      logger.error('[GitHub OAuth] State provider mismatch')
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=provider_mismatch`)
    }

    const { projectId } = state
    const redirectTo = isSafeRedirect(state.redirectTo) ? state.redirectTo : '/app'

    // ✅ SECURITY: Load project-specific OAuth config
    const oauthConfig = await prisma.workspaceOAuthConfig.findUnique({
      where: {
        projectId_provider: {
          projectId,
          provider: 'github',
        },
      },
    })

    if (!oauthConfig || !oauthConfig.enabled) {
      logger.error(`[GitHub OAuth] No config found for project ${projectId}`)
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=oauth_not_configured`)
    }

    // Exchange code for tokens using project-specific credentials
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        client_id: oauthConfig.clientId,
        client_secret: oauthConfig.clientSecret,
        code,
        redirect_uri: oauthConfig.redirectUri || `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/api/auth/github/callback`,
      }),
    })

    if (!tokenResponse.ok) {
      const errorData = await tokenResponse.text()
      logger.error('Token exchange failed:', errorData)
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=token_failed`)
    }

    const tokens = await tokenResponse.json()

    if (tokens.error) {
      logger.error('GitHub token error:', tokens.error_description)
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=${tokens.error}`)
    }

    // Get user info
    const userInfoResponse = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    })

    if (!userInfoResponse.ok) {
      logger.error('Failed to get user info')
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=userinfo_failed`)
    }

    const githubUser = await userInfoResponse.json()

    // The verified list, always, rather than the public profile address. This
    // creates a platform account marked emailVerified, and links by address,
    // so an unverified one could claim whichever account already held it.
    const emailsResponse = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    })
    const email = emailsResponse.ok ? githubVerifiedEmail(await emailsResponse.json()) : null

    if (!email) {
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=email_not_verified`)
    }

    // ✅ SECURITY: Find or create user within PROJECT SCOPE
    // Note: User model is global, but session/JWT will be project-scoped
    const signedInAt = new Date()
    let user = await prisma.user.findUnique({
      where: { email },
    })

    // An account with two-factor authentication signs in with its password and
    // authenticator code. Asked before anything is written to the account, so
    // this sign-in links no provider and issues no session for it.
    const refusal = providerSignInRefusal(user)
    if (refusal) {
      return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=${refusal}`)
    }

    if (!user) {
      // An OAuth round trip carries no setup token, so it cannot claim a
      // self-hosted deployment that is waiting for one.
      if (!(await oauthMayCreateAccount())) {
        return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=claim_requires_setup_token`)
      }
      const signupIp = clientIpFromHeaders(request)
      const guard = await assertSignupAllowed(email, signupIp)
      if (!guard.ok) {
        return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=signup_not_allowed`)
      }

      // Create new user (globally unique by email)
      user = await prisma.user.create({
        data: {
          email,
          name: githubUser.name || githubUser.login,
          emailVerified: true, // GitHub reported this address as verified, checked above
          provider: 'github',
          providerId: githubUser.id.toString(),
          lastLogin: signedInAt,
          lastActiveAt: signedInAt,
        },
      })

      logger.info(`[GitHub OAuth] New user created: ${user.email} for project ${projectId}`)
    } else {
      const linkProvider = !user.provider || user.provider === 'email'
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          lastLogin: signedInAt,
          lastActiveAt: signedInAt,
          ...(linkProvider
            ? {
                provider: 'github',
                providerId: githubUser.id.toString(),
                emailVerified: true,
              }
            : {}),
        },
      })
    }

    const photo = githubProfilePhoto(githubUser)
    if (photo) await recordAvatar(user.id, photo)

    // ✅ SECURITY: Create session with projectId for audit trail
    const session = await prisma.session.create({
      data: {
        userId: user.id,
        projectId: projectId, // 🔒 AUDIT: Track which project this session belongs to
        token: `temp-${Date.now()}`, // Will be replaced by JWT
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      },
    })

    // ✅ SECURITY: Create JWT with projectId in payload
    // No `||` fallback: this signs an account session, and a published default
    // would let anyone mint one. See lib/auth/jwt-secret.ts.
    const JWT_SECRET = requireJwtSecret('sign a GitHub OAuth session token')
    const token = sign(
      {
        userId: user.id,
        email: user.email,
        name: user.name,
        projectId: projectId, // 🔒 PROJECT CONTEXT IN JWT!
        provider: 'github',
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    )

    // Update session with actual JWT
    await prisma.session.update({
      where: { id: session.id },
      data: { token: token },
    })

    // Set cookie and redirect
    const response = NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}${redirectTo}`)
    response.cookies.set('auth-token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 60 * 60 * 24 * 7, // 7 days
      path: '/',
    })

    logger.info(`[GitHub OAuth] Successful login: ${user.email} → project ${projectId}`)
    return response
  } catch (error) {
    logger.error('GitHub OAuth callback error:', error)
    return NextResponse.redirect(`${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/auth/login?error=server_error`)
  }
}
