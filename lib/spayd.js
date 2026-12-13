'use strict'
// Česká QR platba – formát SPAYD 1.0 (https://qr-platba.cz/pro-vyvojare/specifikace-formatu/)

const CZ_IBAN = /^CZ\d{22}$/

function ibanValid(iban) {
  const s = String(iban || '').replace(/\s+/g, '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false
  const moved = s.slice(4) + s.slice(0, 4)
  let rem = 0
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch
    for (const d of v) rem = (rem * 10 + Number(d)) % 97
  }
  return rem === 1
}

// zpráva: bez diakritiky, jen povolené znaky, bez '*', max 60 znaků
function cleanMsg(text) {
  return String(text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 .,:;\/+\-_()#]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 60)
}

function spayd({ iban, amount, vs, message, recipient }) {
  const acc = String(iban || '').replace(/\s+/g, '').toUpperCase()
  if (!ibanValid(acc)) throw new Error('Neplatný IBAN')
  const am = Number(amount)
  if (!Number.isFinite(am) || am <= 0 || am > 9999999.99) throw new Error('Neplatná částka')
  const parts = ['SPD*1.0', 'ACC:' + acc, 'AM:' + am.toFixed(2), 'CC:CZK']
  if (vs != null && vs !== '') {
    if (!/^\d{1,10}$/.test(String(vs))) throw new Error('Variabilní symbol musí mít 1–10 číslic')
    parts.push('X-VS:' + vs)
  }
  const rn = cleanMsg(recipient).slice(0, 35)
  if (rn) parts.push('RN:' + rn)
  const msg = cleanMsg(message)
  if (msg) parts.push('MSG:' + msg)
  return parts.join('*')
}

module.exports = { spayd, ibanValid, cleanMsg, CZ_IBAN }
