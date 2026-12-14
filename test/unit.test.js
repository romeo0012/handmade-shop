'use strict'
const test = require('node:test')
const assert = require('node:assert')
const path = require('path')
const ejs = require('ejs')
const { spayd, ibanValid, cleanMsg } = require('../lib/spayd')
const bb = require('../lib/balikobot')

test('IBAN validace', () => {
  assert.ok(ibanValid('CZ65 0800 0000 1920 0014 5399'))
  assert.ok(!ibanValid('CZ6508000000192000145398'))
  assert.ok(!ibanValid(''))
})

test('SPAYD řetězec', () => {
  const s = spayd({ iban: 'CZ6508000000192000145399', amount: 1969, vs: '100123', recipient: 'Handmade Shop', message: 'Objednávka č. 100123 *x*' })
  assert.strictEqual(s, 'SPD*1.0*ACC:CZ6508000000192000145399*AM:1969.00*CC:CZK*X-VS:100123*RN:Handmade Shop*MSG:Objednavka c. 100123 x')
  assert.ok(!cleanMsg('a*b').includes('*'))
  assert.throws(() => spayd({ iban: 'CZ0000', amount: 1 }), /IBAN/)
  assert.throws(() => spayd({ iban: 'CZ6508000000192000145399', amount: 0 }), /částka/)
  assert.throws(() => spayd({ iban: 'CZ6508000000192000145399', amount: 5, vs: '12ab' }), /symbol/)
})

test('Balíkobot: vypnuto bez klíčů, zásilka přes mock fetch', async () => {
  delete process.env.BALIKOBOT_USER; delete process.env.BALIKOBOT_KEY
  assert.ok(!bb.enabled())
  process.env.BALIKOBOT_USER = 'u'; process.env.BALIKOBOT_KEY = 'k'
  assert.ok(bb.enabled())
  const calls = []
  const fake = async (url, opt) => {
    calls.push({ url, opt })
    const body = url.endsWith('/add')
      ? { status: 200, packages: [{ status: 200, package_id: 'P1', track_url: 'https://t/1', label_url: 'https://l/1' }] }
      : { status: 200, branches: [{ id: 'B7', name: 'Výdejna', city: 'Praha', street: 'Ulice 1', zip: '11000' }] }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  const order = { number: 100123, id: 100123, shipping_carrier: 'zasilkovna', pickup_point_id: 'B7', customer_name: 'A B', customer_email: 'a@b.cz', customer_phone: '123', address_zip: '', total: 1969 }
  const r = await bb.createPackage(order, fake)
  assert.deepStrictEqual(r, { packageId: 'P1', trackingUrl: 'https://t/1', labelUrl: 'https://l/1' })
  assert.match(calls[0].url, /\/zasilkovna\/add$/)
  assert.match(calls[0].opt.headers.Authorization, /^Basic /)
  const pkg = JSON.parse(calls[0].opt.body)[0]
  assert.strictEqual(pkg.branch_id, 'B7')
  const br = await bb.branches('zasilkovna', fake)
  assert.deepStrictEqual(br[0].id, 'B7')
  assert.deepStrictEqual(await bb.branches('ppl', fake), [])
  const bad = async () => ({ ok: false, status: 401, text: async () => '{"message":"nope"}' })
  await assert.rejects(() => bb.createPackage(order, bad), /401/)
})

test('šablony se vykreslí', async () => {
  const v = n => path.join(__dirname, '..', 'views', n + '.ejs')
  const base = { csrf: 'tok', cart: [{ id: 'a', name: 'Kabelka', price: 100, qty: 2 }], isAdmin: false, adminRole: 'admin', money: n => String(n) }
  const items = [{ name: 'Kabelka', qty: 1, price: 100 }]
  const order = { id: 100001, status: 'new', total: 179, shipping_price: 79, shipping_carrier: 'zasilkovna', pickup_point_name: 'X', pickup_point_id: '1', items, customer_name: 'N', customer_email: 'e@x.cz', customer_phone: '', created_at: new Date(), note: '', package_id: '', tracking_url: '', label_url: '', address_street: '', address_zip: '', address_city: '' }
  const carriers = bb.CARRIERS
  const cases = [
    ['checkout', { total: 200, carriers, apiOn: false, error: 'Chyba <b>', form: {} }],
    ['cart', { total: 200 }],
    ['order', { order, qr: 'data:image/png;base64,AA', spaydText: 'x', iban: 'CZ65', carrier: carriers.zasilkovna, shopName: 'S', payNote: 'Poznámka' }],
    ['admin-login', { error: null, oidcOn: true, localOn: true }],
    ['admin-settings', { cfg: { name: 'S', iban: 'CZ70', payNote: '', carriers }, saved: true, error: 'e', apiOn: false, who: 'u' }],
    ['admin-orders', { orders: [{ ...order, status: 'paid' }], carriers }],
    ['admin-order', { order, carrier: carriers.zasilkovna, apiOn: true, msg: 'm' }],
  ]
  for (const [name, data] of cases) {
    const html = await ejs.renderFile(v(name), { ...base, ...data })
    assert.ok(html.includes('</html>') || html.includes('<main'), name)
  }
  const html = await ejs.renderFile(v('checkout'), { ...base, total: 1, carriers, apiOn: false, error: 'Chyba <b>', form: {} })
  assert.ok(html.includes('Chyba &lt;b&gt;'), 'escapování')
  assert.ok(html.includes('name="_csrf"'))
  // prodejce v navigaci nevidí objednávky ani nastavení
  const adm = await ejs.renderFile(v('admin'), { ...base, adminRole: 'admin', products: [] })
  const sel = await ejs.renderFile(v('admin'), { ...base, adminRole: 'seller', products: [] })
  assert.ok(adm.includes('/admin/settings') && adm.includes('/admin/orders'))
  assert.ok(!sel.includes('/admin/settings') && !sel.includes('/admin/orders') && sel.includes('/admin'))
})

test('události: JSON řádek a snapshot počtů', async () => {
  const events = require('../lib/events')
  const lines = []; const orig = process.stdout.write
  process.stdout.write = c => { lines.push(String(c)); return true }
  try {
    events.emit('order_created', { order_id: 100001, total: 179, carrier: 'ppl' })
    await events.snapshot({ query: async () => [[{ status: 'new', n: 2, sum_total: 300 }, { status: 'paid', n: 1, sum_total: 179 }, { status: 'shipped', n: 3, sum_total: 900 }]] })
  } finally { process.stdout.write = orig }
  const a = JSON.parse(lines[0]), b = JSON.parse(lines[1])
  assert.strictEqual(a.event, 'order_created'); assert.strictEqual(a.message, 'order_created #100001'); assert.strictEqual(a.carrier, 'ppl')
  assert.deepStrictEqual([b.orders_new, b.orders_paid, b.orders_shipped, b.orders_cancelled, b.revenue_paid], [2, 1, 3, 0, 1079])
})
