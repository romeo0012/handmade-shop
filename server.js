'use strict'
const express = require('express')
const session = require('express-session')
const path = require('path')
const crypto = require('crypto')
const multer = require('multer')
const QRCode = require('qrcode')

const db = require('./db')
const { MariaStore } = require('./lib/session-store')
const { spayd, ibanValid } = require('./lib/spayd')
const balikobot = require('./lib/balikobot')
const events = require('./lib/events')
const oidc = require('./lib/oidc')

const PORT = process.env.PORT || 3001
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex')
const CARRIER_KEYS = Object.keys(balikobot.CARRIERS)

// nastavení obchodu: hodnoty z databáze (admin → Nastavení), jinak proměnné prostředí / výchozí
async function loadConfig() {
  const st = await db.getSettings().catch(() => ({}))
  const carriers = {}
  for (const k of CARRIER_KEYS) {
    const price = parseInt(st['price_' + k], 10)
    carriers[k] = { ...balikobot.CARRIERS[k], price: Number.isFinite(price) && price >= 0 ? price : balikobot.CARRIERS[k].price }
  }
  return {
    iban: (st.iban || process.env.SHOP_IBAN || '').replace(/\s+/g, '').toUpperCase(),
    name: st.shop_name || process.env.SHOP_NAME || 'Handmade Shop',
    payNote: st.pay_note || '',
    carriers,
  }
}

const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, !!IMAGE_EXT[file.mimetype]),
})

const app = express()
app.set('view engine', 'ejs')
app.set('views', path.join(__dirname, 'views'))
app.set('trust proxy', 1)
app.use(express.static(path.join(__dirname, 'public')))

// fotky produktů jsou v databázi (tabulka product_images)
app.get('/media/:id', async (req, res) => {
  const img = /^\d{1,9}$/.test(req.params.id) ? await db.getImage(Number(req.params.id)) : null
  if (!img) return res.status(404).send('Nenalezeno')
  res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff' })
  res.send(img.data)
})
app.use(express.urlencoded({ extended: false, limit: '100kb' }))

app.get('/healthz', async (req, res) => {
  try { await db.getPool().query('SELECT 1'); res.json({ status: 'ok' }) } catch { res.status(503).json({ status: 'db-down' }) }
})

app.use(session({
  name: 'shop.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: new MariaStore(db.getPool()),
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7 * 24 * 3600 * 1000 },
}))

// CSRF: token v session, ověřuje se u každého POST (multipart ověřuje až route po multeru)
function csrfOk(req) {
  const sent = (req.body && req.body._csrf) || req.query._csrf || req.get('x-csrf-token') || ''
  const want = req.session.csrf || ''
  const a = Buffer.from(String(sent)); const b = Buffer.from(want)
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)
}
app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(16).toString('hex')
  res.locals.csrf = req.session.csrf
  res.locals.cart = req.session.cart || []
  res.locals.isAdmin = !!req.session.admin
  res.locals.adminRole = req.session.admin ? (req.session.admin.role || 'admin') : null
  res.locals.money = n => Number(n).toLocaleString('cs-CZ')
  if (req.method === 'POST' && !(req.headers['content-type'] || '').startsWith('multipart/')) {
    if (!csrfOk(req)) return res.status(403).send('Neplatný bezpečnostní token (CSRF). Obnovte stránku a zkuste to znovu.')
  }
  next()
})

const intOr = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d }
const cartTotal = cart => cart.reduce((s, i) => s + i.price * i.qty, 0)

// ---------- katalog ----------
app.get('/', async (req, res) => {
  const products = await db.listProducts()
  res.render('index', { bags: products.filter(p => p.category === 'bag'), knits: products.filter(p => p.category === 'knit') })
})

app.get('/product/:id', async (req, res) => {
  const product = await db.getProduct(req.params.id)
  if (!product) return res.redirect('/')
  res.render('product', { product })
})

// ---------- košík ----------
app.post('/cart/add', async (req, res) => {
  const product = await db.getProduct(String(req.body.id || ''))
  if (!product) return res.redirect('/')
  const qty = Math.min(10, Math.max(1, intOr(req.body.qty, 1)))
  const cart = req.session.cart || (req.session.cart = [])
  const existing = cart.find(i => i.id === product.id)
  if (existing) existing.qty = Math.min(10, existing.qty + qty)
  else cart.push({ id: product.id, name: product.name, price: product.price, image: product.image, qty })
  res.redirect('/cart')
})

app.post('/cart/update', (req, res) => {
  const cart = req.session.cart || []
  const id = String(req.body.id || '')
  const q = intOr(req.body.qty, 0)
  if (q > 0) { const it = cart.find(i => i.id === id); if (it) it.qty = Math.min(10, q) }
  else req.session.cart = cart.filter(i => i.id !== id)
  res.redirect('/cart')
})

app.post('/cart/remove', (req, res) => {
  req.session.cart = (req.session.cart || []).filter(i => i.id !== String(req.body.id || ''))
  res.redirect('/cart')
})

app.get('/cart', (req, res) => res.render('cart', { total: cartTotal(req.session.cart || []) }))

app.get('/contact', (req, res) => res.render('contact'))

// ---------- objednávka ----------
app.get('/checkout', async (req, res) => {
  const cart = req.session.cart || []
  if (!cart.length) return res.redirect('/cart')
  const cfg = await loadConfig()
  res.render('checkout', { total: cartTotal(cart), carriers: cfg.carriers, apiOn: balikobot.enabled(), error: null, form: {} })
})

// výdejní místa přepravce (jen když je zapnutý Balíkobot)
app.get('/api/branches/:carrier', async (req, res) => {
  if (!balikobot.enabled() || !balikobot.CARRIERS[req.params.carrier]) return res.json([])
  try { res.json(await balikobot.branches(req.params.carrier)) } catch (e) { console.error(e.message); res.status(502).json({ error: 'Seznam výdejních míst se nepodařilo načíst' }) }
})

const clip = (v, n) => String(v || '').trim().slice(0, n)

app.post('/order', async (req, res) => {
  const cart = req.session.cart || []
  if (!cart.length) return res.redirect('/cart')
  const b = req.body
  const form = {
    name: clip(b.name, 120), email: clip(b.email, 200), phone: clip(b.phone, 40),
    street: clip(b.street, 160), city: clip(b.city, 100), zip: clip(b.zip, 12), note: clip(b.note, 1000),
    carrier: clip(b.carrier, 32), pickupId: clip(b.pickup_id, 64), pickupName: clip(b.pickup_name, 200),
  }
  const total = cartTotal(cart)
  const cfg = await loadConfig()
  const CARRIERS = cfg.carriers
  const fail = msg => res.status(400).render('checkout', { total, carriers: CARRIERS, apiOn: balikobot.enabled(), error: msg, form })
  const carrier = CARRIERS[form.carrier]
  if (!form.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email)) return fail('Vyplňte jméno a platný e-mail.')
  if (!carrier) return fail('Vyberte způsob dopravy.')
  if (carrier.pickup && !form.pickupId) return fail('Vyberte výdejní místo.')
  if (!carrier.pickup && (!form.street || !form.city || !/^\d{3} ?\d{2}$/.test(form.zip))) return fail('Vyplňte doručovací adresu (ulice, město, PSČ).')
  if (!cfg.iban || !ibanValid(cfg.iban)) return fail('Obchod nemá nastavený platný účet pro platbu – kontaktujte nás.')

  // ceny vždy z databáze, ne ze session
  const fresh = await db.getProducts(cart.map(i => i.id))
  const byId = new Map(fresh.map(p => [p.id, p]))
  const lines = cart.filter(i => byId.has(i.id)).map(i => ({ p: byId.get(i.id), qty: i.qty }))
  if (!lines.length) { req.session.cart = []; return res.redirect('/cart') }
  const itemsTotal = lines.reduce((s, l) => s + l.p.price * l.qty, 0)
  const shipping = carrier.price
  const token = crypto.randomBytes(16).toString('hex')

  const conn = await db.getPool().getConnection()
  let orderId
  try {
    await conn.beginTransaction()
    const [r] = await conn.query(
      `INSERT INTO orders (token,customer_name,customer_email,customer_phone,address_street,address_city,address_zip,note,
        shipping_carrier,pickup_point_id,pickup_point_name,shipping_price,items_total,total) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [token, form.name, form.email, form.phone, form.street, form.city, form.zip.replace(/\s+/g, ''), form.note,
        form.carrier, carrier.pickup ? form.pickupId : '', carrier.pickup ? form.pickupName : '', shipping, itemsTotal, itemsTotal + shipping])
    orderId = r.insertId
    for (const l of lines) await conn.query('INSERT INTO order_items (order_id,product_id,name,price,qty) VALUES (?,?,?,?,?)', [orderId, l.p.id, l.p.name, l.p.price, l.qty])
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }

  req.session.cart = []
  events.emit('order_created', { order_id: orderId, status: 'new', total: itemsTotal + shipping, items_total: itemsTotal, shipping_price: shipping, carrier: form.carrier, items: lines.reduce((n, l) => n + l.qty, 0) })
  res.redirect('/order/' + token)
})

async function loadOrder(where, val) {
  const [[o]] = await db.getPool().query('SELECT * FROM orders WHERE ' + where + '=?', [val])
  if (!o) return null
  const [items] = await db.getPool().query('SELECT * FROM order_items WHERE order_id=? ORDER BY id', [o.id])
  return { ...o, items }
}

app.get('/order/:token', async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.token)) return res.redirect('/')
  const order = await loadOrder('token', req.params.token)
  if (!order) return res.redirect('/')
  const cfg = await loadConfig()
  let qr = null, spaydText = null
  if (order.status === 'new') {
    spaydText = spayd({ iban: cfg.iban, amount: order.total, vs: String(order.id), recipient: cfg.name, message: 'Objednavka ' + order.id })
    qr = await QRCode.toDataURL(spaydText, { errorCorrectionLevel: 'M', margin: 2, width: 300 })
  }
  res.render('order', { order, qr, spaydText, iban: cfg.iban, carrier: cfg.carriers[order.shipping_carrier], shopName: cfg.name, payNote: cfg.payNote })
})

// ---------- admin ----------
// Přihlášení: Keycloak (OIDC, role shop-admin); místní heslo ADMIN_PASSWORD jen když OIDC není nastavené nebo je ADMIN_LOCAL_LOGIN=1
const LOCAL_LOGIN = !!ADMIN_PASSWORD && (!oidc.configured() || process.env.ADMIN_LOCAL_LOGIN === '1')
function requireAdmin(req, res, next) {
  if (!oidc.configured() && !LOCAL_LOGIN) return res.status(503).send('Administrace je vypnutá: není nastavené přihlášení přes Keycloak (OIDC_*) ani ADMIN_PASSWORD.')
  if (req.session.admin) return next()
  res.redirect('/admin/login')
}
// úrovně: admin = vše; seller (prodejce) = jen produkty. Starší session bez role se berou jako admin.
const roleOfSession = req => (req.session.admin && req.session.admin.role) || 'admin'
function requireRole(...allowed) {
  return (req, res, next) => requireAdmin(req, res, () => {
    if (allowed.includes(roleOfSession(req))) return next()
    res.status(403).send('Nemáte oprávnění pro tuto stránku (role ' + roleOfSession(req) + '). <a href="/admin">Zpět na produkty</a>')
  })
}
const adminOnly = requireRole('admin'), sellerOrAdmin = requireRole('admin', 'seller')
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(); const y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y) }
const baseUrl = req => (process.env.PUBLIC_URL || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '')
const adminName = req => (req.session.admin && req.session.admin.user) || 'admin'

app.get('/admin/login', async (req, res) => {
  if (oidc.configured()) {
    if (req.query.local === '1' && LOCAL_LOGIN) return res.render('admin-login', { error: null, oidcOn: true, localOn: true })
    if (req.query.error) return res.status(403).render('admin-login', { error: String(req.query.error).slice(0, 200), oidcOn: true, localOn: LOCAL_LOGIN })
    return res.render('admin-login', { error: null, oidcOn: true, localOn: LOCAL_LOGIN })
  }
  res.render('admin-login', { error: null, oidcOn: false, localOn: LOCAL_LOGIN })
})

// zahájení přihlášení v Keycloaku (POST kvůli CSRF)
app.post('/admin/login/keycloak', async (req, res) => {
  if (!oidc.configured()) return res.redirect('/admin/login')
  const login = oidc.newLogin()
  req.session.oidc = login
  try { res.redirect(await oidc.authUrl(login, baseUrl(req) + '/admin/callback')) }
  catch (e) { console.error('OIDC: ' + e.message); res.redirect('/admin/login?error=' + encodeURIComponent('Keycloak není dostupný.')) }
})

app.get('/admin/callback', async (req, res) => {
  const login = req.session.oidc; delete req.session.oidc
  const fail = msg => res.redirect('/admin/login?error=' + encodeURIComponent(msg))
  if (!login || !req.query.code || !req.query.state || req.query.state !== login.state) return fail('Přihlášení se nezdařilo (neplatný stav). Zkuste to znovu.')
  try {
    const id = await oidc.finish({ code: String(req.query.code), login, redirectUri: baseUrl(req) + '/admin/callback' })
    const role = oidc.roleOf(id)
    if (!role) { events.emit('admin_login_denied', { user: id.user }); return fail('Účet ' + id.user + ' nemá roli ' + oidc.ADMIN_ROLE + ' ani ' + oidc.SELLER_ROLE + '.') }
    const cart = req.session.cart
    req.session.regenerate(err => {
      if (err) return fail('Chyba session.')
      req.session.admin = { user: id.user, email: id.email, oidc: true, role }
      req.session.cart = cart
      req.session.csrf = crypto.randomBytes(16).toString('hex')
      events.emit('admin_login', { user: id.user, role })
      req.session.save(() => res.redirect('/admin'))
    })
  } catch (e) { console.error('OIDC: ' + e.message); fail('Přihlášení se nezdařilo: ' + e.message) }
})

const attempts = new Map()
app.post('/admin/login', (req, res) => {
  if (!LOCAL_LOGIN) return res.redirect('/admin/login')
  const ip = req.ip, now = Date.now()
  const a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60 * 1000)
  const view = e => ({ error: e, oidcOn: oidc.configured(), localOn: true })
  if (a.length >= 10) return res.status(429).render('admin-login', view('Příliš mnoho pokusů, zkuste to za chvíli.'))
  if (safeEq(req.body.password || '', ADMIN_PASSWORD)) {
    attempts.delete(ip)
    return req.session.regenerate(err => {
      if (err) throw err
      req.session.admin = { user: 'admin (místní heslo)', local: true, role: 'admin' }
      req.session.csrf = crypto.randomBytes(16).toString('hex')
      events.emit('admin_login', { user: 'local' })
      req.session.save(() => res.redirect('/admin'))
    })
  }
  a.push(now); attempts.set(ip, a)
  events.emit('admin_login_failed', { ip })
  res.status(401).render('admin-login', view('Nesprávné heslo.'))
})

app.post('/admin/logout', async (req, res) => {
  const viaKc = req.session.admin && req.session.admin.oidc && oidc.configured()
  req.session.destroy(async () => {
    if (viaKc) { try { return res.redirect(await oidc.logoutUrl(baseUrl(req) + '/')) } catch {} }
    res.redirect('/')
  })
})

// nastavení obchodu (IBAN, název, ceny dopravy, poznámka k platbě)
app.get('/admin/settings', adminOnly, async (req, res) => {
  const cfg = await loadConfig()
  res.render('admin-settings', { cfg, saved: req.query.saved === '1', error: req.query.error || '', apiOn: balikobot.enabled(), who: adminName(req) })
})
app.post('/admin/settings', adminOnly, async (req, res) => {
  const b = req.body
  const iban = String(b.iban || '').replace(/\s+/g, '').toUpperCase()
  const back = msg => res.redirect('/admin/settings?error=' + encodeURIComponent(msg))
  if (!iban || !ibanValid(iban)) return back('Neplatný IBAN (zkontrolujte kontrolní číslice).')
  const name = clip(b.shop_name, 100)
  if (!name) return back('Vyplňte název obchodu.')
  const upd = { iban, shop_name: name, pay_note: clip(b.pay_note, 500) }
  for (const k of CARRIER_KEYS) {
    const p = parseInt(b['price_' + k], 10)
    if (!Number.isFinite(p) || p < 0 || p > 5000) return back('Cena dopravy musí být číslo 0 až 5000 Kč.')
    upd['price_' + k] = p
  }
  await db.saveSettings(upd, adminName(req))
  events.emit('settings_changed', { user: adminName(req), keys: Object.keys(upd).join(',') })
  res.redirect('/admin/settings?saved=1')
})

app.get('/admin', sellerOrAdmin, async (req, res) => res.render('admin', { products: await db.listProducts() }))

app.get('/admin/product/:id', sellerOrAdmin, async (req, res) => {
  const product = await db.getProduct(req.params.id)
  if (!product) return res.redirect('/admin')
  res.render('admin-product', { product })
})

app.post('/admin/product/:id', sellerOrAdmin, upload.single('photo'), async (req, res) => {
  if (!csrfOk(req)) { return res.status(403).send('Neplatný bezpečnostní token (CSRF).') }
  const product = await db.getProduct(req.params.id)
  if (!product) return res.redirect('/admin')
  const price = intOr(req.body.price, product.price)
  const imageId = req.file ? await db.saveImage(req.file.mimetype, req.file.buffer) : null
  await db.updateProduct(product.id, {
    name: clip(req.body.name, 255) || product.name,
    price: price > 0 ? price : product.price,
    description: req.body.description ? String(req.body.description).slice(0, 5000) : product.description,
    details: req.body.details ? String(req.body.details).split('\n').map(s => s.trim()).filter(Boolean).slice(0, 30) : product.details,
    image: imageId ? '/media/' + imageId : product.image,
  })
  res.redirect('/admin/product/' + product.id)
})

app.get('/admin/orders', adminOnly, async (req, res) => {
  const [orders] = await db.getPool().query('SELECT * FROM orders ORDER BY id DESC LIMIT 200')
  res.render('admin-orders', { orders, carriers: (await loadConfig()).carriers })
})

app.get('/admin/order/:id', adminOnly, async (req, res) => {
  const order = await loadOrder('id', intOr(req.params.id, 0))
  if (!order) return res.redirect('/admin/orders')
  res.render('admin-order', { order, carrier: (await loadConfig()).carriers[order.shipping_carrier], apiOn: balikobot.enabled(), msg: req.query.msg || '' })
})

app.post('/admin/order/:id/status', adminOnly, async (req, res) => {
  const id = intOr(req.params.id, 0)
  const st = String(req.body.status || '')
  if (st === 'paid') await db.getPool().query("UPDATE orders SET status='paid', paid_at=NOW() WHERE id=? AND status='new'", [id])
  else if (st === 'cancelled') await db.getPool().query("UPDATE orders SET status='cancelled' WHERE id=? AND status IN ('new','paid')", [id])
  else if (st === 'shipped') await db.getPool().query("UPDATE orders SET status='shipped', shipped_at=NOW() WHERE id=? AND status='paid'", [id])
  const after = await loadOrder('id', id)
  if (after && after.status === st) events.emit('order_' + st, { order_id: id, status: st, total: after.total, carrier: after.shipping_carrier })
  res.redirect('/admin/order/' + id)
})

app.post('/admin/order/:id/shipment', adminOnly, async (req, res) => {
  const id = intOr(req.params.id, 0)
  const order = await loadOrder('id', id)
  if (!order || order.status !== 'paid') return res.redirect('/admin/order/' + id + '?msg=' + encodeURIComponent('Zásilku lze vytvořit jen u zaplacené objednávky.'))
  if (!balikobot.enabled()) return res.redirect('/admin/order/' + id + '?msg=' + encodeURIComponent('Balíkobot není nastavený – založte zásilku ručně.'))
  if (order.package_id) return res.redirect('/admin/order/' + id + '?msg=' + encodeURIComponent('Zásilka už existuje.'))
  try {
    const r = await balikobot.createPackage(order)
    await db.getPool().query("UPDATE orders SET package_id=?, tracking_url=?, label_url=?, status='shipped', shipped_at=NOW() WHERE id=?", [r.packageId, r.trackingUrl, r.labelUrl, id])
    events.emit('order_shipped', { order_id: id, status: 'shipped', total: order.total, carrier: order.shipping_carrier, package_id: r.packageId })
    res.redirect('/admin/order/' + id + '?msg=' + encodeURIComponent('Zásilka vytvořena.'))
  } catch (e) {
    events.emit('shipment_failed', { order_id: id, carrier: order.shipping_carrier, error: String(e.message).slice(0, 300) })
    console.error(e.message)
    res.redirect('/admin/order/' + id + '?msg=' + encodeURIComponent(e.message))
  }
})

// chyby
app.use((err, req, res, next) => {
  console.error(err)
  if (res.headersSent) return next(err)
  res.status(500).send('Chyba serveru. Zkuste to prosím znovu.')
})

if (require.main === module) {
  db.migrate().then(() => {
    app.listen(PORT, () => console.log('Handmade Shop running on http://localhost:' + PORT))
    events.startSnapshots(db.getPool())
    if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD není nastaveno – administrace je vypnutá.')
    if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET není nastaveno – session se po restartu zneplatní.')
  }).catch(e => { console.error('Start selhal:', e); process.exit(1) })
}

module.exports = { app }
