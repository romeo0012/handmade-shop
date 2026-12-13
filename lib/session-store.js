'use strict'
const session = require('express-session')

// Úložiště session v MariaDB (tabulka sessions), košík přežije restart podu.
class MariaStore extends session.Store {
  constructor(pool, { ttlMs = 7 * 24 * 3600 * 1000 } = {}) {
    super()
    this.pool = pool
    this.ttlMs = ttlMs
    this.timer = setInterval(() => this.pool.query('DELETE FROM sessions WHERE expires < ?', [Date.now()]).catch(() => {}), 15 * 60 * 1000)
    this.timer.unref()
  }
  get(sid, cb) {
    this.pool.query('SELECT data FROM sessions WHERE sid=? AND expires>=?', [sid, Date.now()])
      .then(([rows]) => cb(null, rows[0] ? JSON.parse(rows[0].data) : null))
      .catch(cb)
  }
  set(sid, sess, cb) {
    const exp = sess && sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + this.ttlMs
    this.pool.query('REPLACE INTO sessions (sid,data,expires) VALUES (?,?,?)', [sid, JSON.stringify(sess), exp])
      .then(() => cb && cb(null)).catch(e => cb && cb(e))
  }
  touch(sid, sess, cb) {
    const exp = sess && sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + this.ttlMs
    this.pool.query('UPDATE sessions SET expires=? WHERE sid=?', [exp, sid]).then(() => cb && cb(null)).catch(e => cb && cb(e))
  }
  destroy(sid, cb) {
    this.pool.query('DELETE FROM sessions WHERE sid=?', [sid]).then(() => cb && cb(null)).catch(e => cb && cb(e))
  }
}
module.exports = { MariaStore }
