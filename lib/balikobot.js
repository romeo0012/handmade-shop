'use strict'
// Klient Balíkobot API v2 (https://api.balikobot.cz). Přihlášení: HTTP Basic (API uživatel : API klíč).
// Bez BALIKOBOT_USER/BALIKOBOT_KEY je integrace vypnutá a objednávky se zakládají ručně.

const BASE = (process.env.BALIKOBOT_URL || 'https://api.balikobot.cz').replace(/\/+$/, '')

// dopravce v obchodě → kód přepravce v Balíkobotu a výchozí služba
const CARRIERS = {
  zasilkovna: { label: 'Zásilkovna – výdejní místo', shipper: 'zasilkovna', pickup: true, price: 79, service: '' },
  balikovna: { label: 'Balíkovna (Česká pošta) – výdejní místo', shipper: 'cp', pickup: true, price: 69, service: 'NB' },
  ppl: { label: 'PPL – doručení na adresu', shipper: 'ppl', pickup: false, price: 109, service: '1' },
  dpd: { label: 'DPD – doručení na adresu', shipper: 'dpd', pickup: false, price: 119, service: '3' },
}

function enabled() { return !!(process.env.BALIKOBOT_USER && process.env.BALIKOBOT_KEY) }

function headers() {
  const auth = Buffer.from(process.env.BALIKOBOT_USER + ':' + process.env.BALIKOBOT_KEY).toString('base64')
  return { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json', Accept: 'application/json' }
}

async function call(method, path, body, fetchImpl = fetch) {
  const res = await fetchImpl(BASE + path, { method, headers: headers(), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = null }
  if (!res.ok || (json && json.status && Number(json.status) >= 400)) {
    const msg = json && (json.message || json.error || JSON.stringify(json).slice(0, 300))
    throw new Error('Balíkobot ' + res.status + ': ' + (msg || text.slice(0, 200)))
  }
  return json
}

// seznam výdejních míst přepravce (jen pickup dopravci)
async function branches(carrierKey, fetchImpl) {
  const c = CARRIERS[carrierKey]
  if (!c || !c.pickup) return []
  const out = await call('GET', '/' + c.shipper + '/branches', null, fetchImpl)
  const list = (out && out.branches) || []
  return list.map(b => ({ id: String(b.id || b.branch_id), name: b.name || b.address || '', city: b.city || '', street: b.street || '', zip: b.zip || '' }))
}

// vytvoří zásilku pro objednávku; vrací { packageId, trackingUrl, labelUrl }
async function createPackage(order, fetchImpl) {
  const c = CARRIERS[order.shipping_carrier]
  if (!c) throw new Error('Neznámý dopravce: ' + order.shipping_carrier)
  const pkg = {
    eid: 'OBJ' + order.number,
    real_order_id: String(order.number),
    rec_name: order.customer_name,
    rec_email: order.customer_email,
    rec_phone: order.customer_phone || '',
    rec_street: order.address_street,
    rec_city: order.address_city,
    rec_zip: String(order.address_zip || '').replace(/\s+/g, ''),
    rec_country: 'CZ',
    price: Number(order.total),
    weight: 1,
  }
  if (c.service) pkg.service_type = c.service
  if (c.pickup) pkg.branch_id = order.pickup_point_id
  // zaplaceno předem QR platbou, dobírka se nepoužívá
  const out = await call('POST', '/' + c.shipper + '/add', [pkg], fetchImpl)
  const p = out && out.packages && out.packages[0]
  if (!p || (p.status && Number(p.status) >= 400)) {
    const errs = p && p.errors ? JSON.stringify(p.errors).slice(0, 300) : 'neznámá chyba'
    throw new Error('Balíkobot odmítl zásilku: ' + errs)
  }
  return { packageId: String(p.package_id || p.carrier_id || ''), trackingUrl: p.track_url || '', labelUrl: p.label_url || (out.labels_url || '') }
}

module.exports = { CARRIERS, enabled, branches, createPackage, call }
