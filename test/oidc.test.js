'use strict'
const test = require('node:test')
const assert = require('node:assert')

process.env.OIDC_ISSUER = 'https://kc.example/realms/k8s'
process.env.OIDC_CLIENT_ID = 'shop'
process.env.OIDC_CLIENT_SECRET = 'sekret'
const oidc = require('../lib/oidc')

const jwt = p => 'x.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.y'
const D = { issuer: 'https://kc.example/realms/k8s', authorization_endpoint: 'https://kc.example/auth', token_endpoint: 'https://kc.example/token', end_session_endpoint: 'https://kc.example/logout' }

function fakeFetch(claims) {
  return async (url, opt) => {
    if (url.endsWith('/.well-known/openid-configuration')) return { ok: true, json: async () => D }
    if (url === D.token_endpoint) { fakeFetch.body = String(opt.body); return { ok: true, json: async () => ({ id_token: jwt(claims) }) } }
    throw new Error('neznámé URL ' + url)
  }
}

test('oidc: konfigurace, URL přihlášení s PKCE, výměna kódu a role', async () => {
  assert.ok(oidc.configured())
  const login = oidc.newLogin()
  const ff = fakeFetch({ iss: D.issuer, aud: 'shop', exp: Math.floor(Date.now() / 1000) + 300, nonce: login.nonce, preferred_username: 'roman', email: 'r@x.cz', roles: ['shop-admin', 'x'] })
  const url = new URL(await oidc.authUrl(login, 'https://shop/admin/callback', ff))
  assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256'); assert.strictEqual(url.searchParams.get('state'), login.state)
  assert.strictEqual(url.searchParams.get('redirect_uri'), 'https://shop/admin/callback')
  const id = await oidc.finish({ code: 'abc', login, redirectUri: 'https://shop/admin/callback' }, ff)
  assert.strictEqual(id.user, 'roman'); assert.ok(oidc.isAdmin(id))
  assert.ok(fakeFetch.body.includes('code_verifier=' + login.verifier))
  assert.match(await oidc.logoutUrl('https://shop/', ff), /^https:\/\/kc\.example\/logout\?/)
})

test('oidc: špatný nonce, audience, issuer, prošlý token a chybějící role se odmítnou', async () => {
  const login = oidc.newLogin(), base = { iss: D.issuer, aud: 'shop', exp: Math.floor(Date.now() / 1000) + 300, nonce: login.nonce, preferred_username: 'u', roles: [] }
  for (const [bad, re] of [[{ nonce: 'jiny' }, /nonce/], [{ aud: 'jiny' }, /klienta/], [{ iss: 'https://evil' }, /issuer/], [{ exp: 1 }, /vypršel/]]) {
    await assert.rejects(() => oidc.finish({ code: 'c', login, redirectUri: 'r' }, fakeFetch({ ...base, ...bad })), re)
  }
  const id = await oidc.finish({ code: 'c', login, redirectUri: 'r' }, fakeFetch(base))
  assert.ok(!oidc.isAdmin(id))
})

test('roleOf: admin / seller / bez role', () => {
  assert.equal(oidc.roleOf({ roles: ['shop-admin', 'x'] }), 'admin')
  assert.equal(oidc.roleOf({ roles: ['shop-seller'] }), 'seller')
  assert.equal(oidc.roleOf({ roles: ['shop-admin', 'shop-seller'] }), 'admin')
  assert.equal(oidc.roleOf({ roles: ['kibana-viewer'] }), null)
})
