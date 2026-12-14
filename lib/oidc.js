'use strict'
// Přihlášení administrátora přes Keycloak (OpenID Connect, Authorization Code + PKCE, důvěrný klient).
// ID token se získá přímo z token endpointu přes TLS (OIDC Core 3.1.3.7), kontroluje se iss, aud, exp a nonce.
const crypto = require('crypto')

const b64u = b => Buffer.from(b).toString('base64url')

function configured() { return !!(process.env.OIDC_ISSUER && process.env.OIDC_CLIENT_ID && process.env.OIDC_CLIENT_SECRET) }

let disc = null, discAt = 0
async function discovery(fetchImpl = fetch) {
  if (disc && Date.now() - discAt < 3600e3) return disc
  const issuer = process.env.OIDC_ISSUER.replace(/\/+$/, '')
  const r = await fetchImpl(issuer + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(10000) })
  if (!r.ok) throw new Error('Keycloak discovery HTTP ' + r.status)
  disc = await r.json(); discAt = Date.now()
  if (disc.issuer !== issuer) throw new Error('Keycloak vrátil jiný issuer')
  return disc
}

function newLogin() {
  const verifier = b64u(crypto.randomBytes(32))
  return { state: b64u(crypto.randomBytes(16)), nonce: b64u(crypto.randomBytes(16)), verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) }
}

async function authUrl(login, redirectUri, fetchImpl) {
  const d = await discovery(fetchImpl)
  const q = new URLSearchParams({ response_type: 'code', client_id: process.env.OIDC_CLIENT_ID, redirect_uri: redirectUri, scope: 'openid email profile',
    state: login.state, nonce: login.nonce, code_challenge: login.challenge, code_challenge_method: 'S256' })
  return d.authorization_endpoint + '?' + q
}

function decodeJwt(t) {
  const p = String(t).split('.')
  if (p.length !== 3) throw new Error('Neplatný ID token')
  return JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8'))
}

// vrací { user, email, roles }; vyhodí chybu, když kód nebo token nesedí
async function finish({ code, login, redirectUri }, fetchImpl = fetch) {
  const d = await discovery(fetchImpl)
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: process.env.OIDC_CLIENT_ID, client_secret: process.env.OIDC_CLIENT_SECRET, code_verifier: login.verifier })
  const r = await fetchImpl(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) })
  if (!r.ok) throw new Error('Keycloak token HTTP ' + r.status)
  const tok = await r.json()
  const c = decodeJwt(tok.id_token)
  const aud = [].concat(c.aud || [])
  if (c.iss !== d.issuer) throw new Error('Neplatný issuer tokenu')
  if (!aud.includes(process.env.OIDC_CLIENT_ID)) throw new Error('Token je pro jiného klienta')
  if (!c.exp || c.exp * 1000 < Date.now() - 60e3) throw new Error('Token vypršel')
  if (c.nonce !== login.nonce) throw new Error('Neplatný nonce')
  // role ze claimu roles (mapper realm rolí) nebo z access tokenu
  let roles = Array.isArray(c.roles) ? c.roles : []
  if (!roles.length && tok.access_token) { try { const a = decodeJwt(tok.access_token); roles = (a.realm_access && a.realm_access.roles) || a.roles || [] } catch {} }
  return { user: c.preferred_username || c.email || c.sub, email: c.email || '', roles }
}

const ADMIN_ROLE = process.env.OIDC_ADMIN_ROLE || 'shop-admin'
const SELLER_ROLE = process.env.OIDC_SELLER_ROLE || 'shop-seller'
const isAdmin = id => id.roles.includes(ADMIN_ROLE)
// úroveň přístupu: admin (vše), seller (jen produkty) nebo null (bez přístupu)
const roleOf = id => (id.roles.includes(ADMIN_ROLE) ? 'admin' : id.roles.includes(SELLER_ROLE) ? 'seller' : null)

async function logoutUrl(postLogoutRedirect, fetchImpl) {
  const d = await discovery(fetchImpl)
  if (!d.end_session_endpoint) return postLogoutRedirect
  return d.end_session_endpoint + '?' + new URLSearchParams({ client_id: process.env.OIDC_CLIENT_ID, post_logout_redirect_uri: postLogoutRedirect })
}

module.exports = { configured, newLogin, authUrl, finish, isAdmin, roleOf, logoutUrl, decodeJwt, ADMIN_ROLE, SELLER_ROLE, _reset() { disc = null } }
