// Client-side auth utility - handles token storage and auto-refresh

export function getToken(): string {
  try { return localStorage.getItem('easonet_token') ?? '' } catch { return '' }
}

export function getRefreshToken(): string {
  try { return localStorage.getItem('easonet_refresh_token') ?? '' } catch { return '' }
}

// When to refresh, worked out from the token itself. Hard-coding "55 minutes" broke whenever
// Supabase's JWT expiry was set shorter than an hour: the app kept sending a dead token and
// the inbox went quiet.
//
// We use the token's *lifetime* (exp - iat, both server time) counted from now, not its
// absolute `exp`, so a computer clock that's a few minutes off doesn't make us refresh too
// late (or on every request). setTokens is only ever called with a token that was just
// issued, so "now" is effectively iat. Refresh 2 minutes early, or a quarter of the
// lifetime early for very short-lived tokens.
const FALLBACK_LIFETIME_MS = 10 * 60 * 1000

function decodePayload(accessToken: string): { exp?: unknown; iat?: unknown } | null {
  try {
    return JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
  } catch { return null }
}

function expiryFromToken(accessToken: string): number {
  const p = decodePayload(accessToken)
  if (p && typeof p.exp === 'number' && typeof p.iat === 'number' && p.exp > p.iat) {
    const lifetimeMs = (p.exp - p.iat) * 1000
    const marginMs = Math.min(2 * 60 * 1000, lifetimeMs / 4)
    return Date.now() + lifetimeMs - marginMs
  }
  return Date.now() + FALLBACK_LIFETIME_MS // unknown lifetime: refresh early rather than late
}

export function setTokens(accessToken: string, refreshToken: string, user: object) {
  try {
    localStorage.setItem('easonet_token', accessToken)
    localStorage.setItem('easonet_refresh_token', refreshToken)
    localStorage.setItem('easonet_user', JSON.stringify(user))
    localStorage.setItem('easonet_token_expiry', String(expiryFromToken(accessToken)))
  } catch {}
}

// Update the cached user without touching the tokens or their expiry.
export function setStoredUser(user: object) {
  try { localStorage.setItem('easonet_user', JSON.stringify(user)) } catch {}
}

export function clearTokens() {
  try {
    localStorage.removeItem('easonet_token')
    localStorage.removeItem('easonet_refresh_token')
    localStorage.removeItem('easonet_user')
    localStorage.removeItem('easonet_token_expiry')
  } catch {}
}

export function isTokenExpired(): boolean {
  try {
    const expiry = localStorage.getItem('easonet_token_expiry')
    if (!expiry) return true
    return Date.now() > parseInt(expiry)
  } catch { return true }
}

// Supabase refresh tokens are single-use and rotate on every refresh. Without this,
// two components mounting at once (e.g. loadIdentities + loadThreads on app load) each
// independently see an expired token and both fire a refresh with the same refresh
// token - the second one lands on an already-rotated token, fails, and (depending on
// Supabase's reuse-detection) can revoke the whole session. Sharing one in-flight
// refresh across every caller closes that race.
let refreshPromise: Promise<boolean> | null = null

async function doRefresh(): Promise<boolean> {
  const refreshToken = getRefreshToken()
  if (!refreshToken) return false

  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    })
    if (!res.ok) return false
    const data = await res.json()
    setTokens(data.access_token, data.refresh_token, data.user)
    return true
  } catch { return false }
}

export async function refreshTokenIfNeeded(force = false): Promise<boolean> {
  if (!force && !isTokenExpired()) return true
  if (!refreshPromise) refreshPromise = doRefresh().finally(() => { refreshPromise = null })
  return refreshPromise
}

export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const refreshed = await refreshTokenIfNeeded()

  if (!refreshed) {
    // The session is dead and can't be silently repaired - clear it and bounce to login
    // instead of sending a request we already know will be rejected, which is what let
    // this fail silently as "no data" everywhere instead of as a visible logged-out state.
    clearTokens()
    if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
      window.location.href = '/login'
    }
    return new Response(JSON.stringify({ error: 'Session expired' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const send = (token: string) => fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  })

  const sentToken = getToken()
  const res = await send(sentToken)
  if (res.status !== 401) return res

  // The server rejected the token even though we thought it was still good (the laptop
  // slept through the refresh, the session was revoked, etc). Get a fresh token and retry
  // once. If another request already refreshed while this one was in flight, the stored
  // token is newer than the one we sent: just retry with it rather than refreshing again
  // (each extra refresh rotates the single-use refresh token for nothing).
  const ok = getToken() !== sentToken || await refreshTokenIfNeeded(true)
  if (ok) {
    const retry = await send(getToken())
    if (retry.status !== 401) return retry
  }

  // Still rejected: the session is dead. Every 401 from an authFetch'd route means "not
  // signed in", so show the logged-out state instead of letting callers read the error
  // body as an empty inbox.
  clearTokens()
  if (typeof window !== 'undefined' && window.location.pathname !== '/login') window.location.href = '/login'
  return res
}
