'use strict'
// Strukturované události obchodu: jeden JSON řádek na stdout. Filebeat (anotace co.elastic.logs/json.target=shop)
// je v Elasticsearchi rozloží do polí shop.*, v Kibaně z nich vzniká přehled objednávek.

function emit(event, fields) {
  const rec = { event, message: event + (fields && fields.order_id ? ' #' + fields.order_id : ''), ...fields }
  process.stdout.write(JSON.stringify(rec) + '\n')
}

// počty objednávek podle stavu a tržba zaplacených/odeslaných; loguje se pravidelně jako orders_snapshot
async function snapshot(pool) {
  const [rows] = await pool.query('SELECT status, COUNT(*) AS n, COALESCE(SUM(total),0) AS sum_total FROM orders GROUP BY status')
  const by = { new: 0, paid: 0, shipped: 0, cancelled: 0 }
  let revenue = 0
  for (const r of rows) { by[r.status] = Number(r.n); if (r.status === 'paid' || r.status === 'shipped') revenue += Number(r.sum_total) }
  emit('orders_snapshot', { orders_new: by.new, orders_paid: by.paid, orders_shipped: by.shipped, orders_cancelled: by.cancelled, revenue_paid: revenue })
}

function startSnapshots(pool, everyMs = 60000) {
  const run = () => snapshot(pool).catch(e => console.error('snapshot selhal: ' + e.message))
  run()
  const t = setInterval(run, everyMs); t.unref()
  return t
}

module.exports = { emit, snapshot, startSnapshots }
