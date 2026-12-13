'use strict'
// Integrační test toku objednávky s falešnou DB (bez MariaDB): session, CSRF, košík, objednávka, QR, admin.
const test = require('node:test')
const assert = require('node:assert')
const path = require('path')

process.env.SHOP_IBAN = 'CZ6508000000192000145399'
process.env.ADMIN_PASSWORD = 'tajne-heslo'
process.env.SESSION_SECRET = 'x'.repeat(32)
delete process.env.BALIKOBOT_USER; delete process.env.BALIKOBOT_KEY

const sessions = new Map(); const orders = []; const items = []
const products = [{ id: 'bag-01', name: 'Kabelka', category: 'bag', price: 1890, image: '', description: 'd', details: ['a'], featured: false }]
const pool = {
  async query(sql, p = []) {
    if (/^SELECT data FROM sessions/.test(sql)) { const r = sessions.get(p[0]); return [r && r.exp >= p[1] ? [{ data: r.data }] : []] }
    if (/^REPLACE INTO sessions/.test(sql)) { sessions.set(p[0], { data: p[1], exp: p[2] }); return [{}] }
    if (/^UPDATE sessions/.test(sql)) { const r = sessions.get(p[1]); if (r) r.exp = p[0]; return [{}] }
    if (/^DELETE FROM sessions WHERE sid/.test(sql)) { sessions.delete(p[0]); return [{}] }
    if (/^DELETE FROM sessions/.test(sql)) return [{}]
    if (/^SELECT 1/.test(sql)) return [[{ 1: 1 }]]
    if (/^SELECT \* FROM orders WHERE (\w+)=/.test(sql)) { const col = sql.match(/WHERE (\w+)=/)[1]; return [orders.filter(o => o[col] === p[0])] }
    if (/^SELECT \* FROM order_items/.test(sql)) return [items.filter(i => i.order_id === p[0])]
    if (/^SELECT \* FROM orders ORDER/.test(sql)) return [[...orders].reverse()]
    if (/^UPDATE orders SET status='paid'/.test(sql)) { const o = orders.find(o => o.id === p[0] && o.status === 'new'); if (o) o.status = 'paid'; return [{}] }
    throw new Error('neznámé SQL: ' + sql)
  },
  async getConnection() {
    return {
      async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
      async query(sql, p) {
        if (/^INSERT INTO orders/.test(sql)) {
          const o = { id: 100001 + orders.length, token: p[0], status: 'new', customer_name: p[1], customer_email: p[2], customer_phone: p[3], address_street: p[4], address_city: p[5], address_zip: p[6], note: p[7], shipping_carrier: p[8], pickup_point_id: p[9], pickup_point_name: p[10], shipping_price: p[11], items_total: p[12], total: p[13], package_id: '', tracking_url: '', label_url: '', created_at: new Date() }
          orders.push(o); return [{ insertId: o.id }]
        }
        if (/^INSERT INTO order_items/.test(sql)) { items.push({ order_id: p[0], product_id: p[1], name: p[2], price: p[3], qty: p[4] }); return [{}] }
        throw new Error('neznámé SQL: ' + sql)
      },
    }
  },
}
const dbPath = require.resolve('../db')
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
  getPool: () => pool, migrate: async () => {},
  listProducts: async () => products, getProduct: async id => products.find(p => p.id === id) || null,
  getProducts: async ids => products.filter(p => ids.includes(p.id)), updateProduct: async () => {},
  saveImage: async () => 7, getImage: async id => id === 7 ? { mime: 'image/png', data: Buffer.from([137, 80, 78, 71]) } : null,
} }
const { app } = require('../server')

function client(base) {
  let cookie = ''
  return async function (method, url, form, extra = {}) {
    const r = await fetch(base + url, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...extra },
      body: form ? new URLSearchParams(form).toString() : undefined })
    const sc = r.headers.getSetCookie(); if (sc.length) cookie = sc.map(c => c.split(';')[0]).join('; ')
    return { status: r.status, loc: r.headers.get('location'), text: await r.text() }
  }
}
const csrfOf = html => (html.match(/name="_csrf" value="([a-f0-9]+)"/) || [])[1]

test('tok objednávky a administrace', async () => {
  const server = app.listen(0); const base = 'http://127.0.0.1:' + server.address().port
  try {
    const c = client(base)
    let r = await c('GET', '/product/bag-01'); assert.strictEqual(r.status, 200)
    const t = csrfOf(r.text); assert.ok(t, 'csrf token ve formuláři')

    r = await c('POST', '/cart/add', { id: 'bag-01', qty: '2' }); assert.strictEqual(r.status, 403, 'bez CSRF tokenu zamítnuto')
    r = await c('POST', '/cart/add', { id: 'bag-01', qty: '2', _csrf: t }); assert.strictEqual(r.status, 302)
    r = await c('GET', '/cart'); assert.ok(r.text.includes('Kabelka') && r.text.includes('/checkout'))

    r = await c('GET', '/media/7'); assert.strictEqual(r.status, 200)
    r = await c('GET', '/media/8'); assert.strictEqual(r.status, 404)
    r = await c('GET', '/media/abc'); assert.strictEqual(r.status, 404)
    r = await c('GET', '/checkout'); assert.strictEqual(r.status, 200)
    r = await c('POST', '/order', { _csrf: t, name: 'A', email: 'zle', carrier: 'ppl' }); assert.strictEqual(r.status, 400)
    r = await c('POST', '/order', { _csrf: t, name: 'Jan Novák', email: 'j@x.cz', phone: '1', carrier: 'ppl', street: 'U 1', city: 'Praha', zip: '110 00' })
    assert.strictEqual(r.status, 302); assert.match(r.loc, /^\/order\/[a-f0-9]{32}$/)
    assert.strictEqual(orders[0].total, 1890 * 2 + 109, 'cena z DB + doprava')
    r = await c('GET', r.loc); assert.ok(r.text.includes('data:image/png;base64') && r.text.includes('100001'))
    r = await c('GET', '/cart'); assert.ok(r.text.includes('prázdný'))

    r = await c('GET', '/admin'); assert.strictEqual(r.loc, '/admin/login')
    r = await c('GET', '/admin/orders'); assert.strictEqual(r.loc, '/admin/login')
    r = await c('POST', '/admin/login', { _csrf: t, password: 'spatne' }); assert.strictEqual(r.status, 401)
    r = await c('POST', '/admin/login', { _csrf: t, password: 'tajne-heslo' }); assert.strictEqual(r.loc, '/admin')
    r = await c('GET', '/admin/orders'); assert.ok(r.text.includes('Jan Novák'))
    r = await c('GET', '/admin/order/100001'); const t2 = csrfOf(r.text); assert.ok(t2)
    r = await c('POST', '/admin/order/100001/status', { status: 'paid' }); assert.strictEqual(r.status, 403)
    r = await c('POST', '/admin/order/100001/status', { _csrf: t2, status: 'paid' }); assert.strictEqual(r.status, 302)
    assert.strictEqual(orders[0].status, 'paid')
    r = await c('POST', '/admin/order/100001/shipment', { _csrf: t2 }); assert.ok(r.loc.includes('Balíkobot'.replace('í', '%C3%AD')) || r.loc.includes('msg='))
  } finally { server.close() }
})
