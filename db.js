'use strict'
const fs = require('fs')
const path = require('path')
const mysql = require('mysql2/promise')

let pool

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST || 'mariadb',
      port: Number(process.env.DB_PORT || 3306),
      database: process.env.DB_NAME || 'shop',
      user: process.env.DB_USER || 'shop',
      password: process.env.DB_PASSWORD || '',
      charset: 'utf8mb4',
      connectionLimit: 10,
      waitForConnections: true,
      decimalNumbers: true,
    })
  }
  return pool
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS products (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    category VARCHAR(32) NOT NULL,
    price INT NOT NULL,
    image VARCHAR(255) NOT NULL DEFAULT '',
    description TEXT NOT NULL,
    details JSON NOT NULL,
    featured TINYINT(1) NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS orders (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    token CHAR(32) NOT NULL UNIQUE,
    status ENUM('new','paid','shipped','cancelled') NOT NULL DEFAULT 'new',
    customer_name VARCHAR(255) NOT NULL,
    customer_email VARCHAR(255) NOT NULL,
    customer_phone VARCHAR(64) NOT NULL DEFAULT '',
    address_street VARCHAR(255) NOT NULL DEFAULT '',
    address_city VARCHAR(128) NOT NULL DEFAULT '',
    address_zip VARCHAR(16) NOT NULL DEFAULT '',
    note TEXT NULL,
    shipping_carrier VARCHAR(32) NOT NULL,
    pickup_point_id VARCHAR(64) NOT NULL DEFAULT '',
    pickup_point_name VARCHAR(255) NOT NULL DEFAULT '',
    shipping_price INT NOT NULL DEFAULT 0,
    items_total INT NOT NULL,
    total INT NOT NULL,
    package_id VARCHAR(64) NOT NULL DEFAULT '',
    tracking_url VARCHAR(512) NOT NULL DEFAULT '',
    label_url VARCHAR(512) NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paid_at TIMESTAMP NULL,
    shipped_at TIMESTAMP NULL,
    KEY idx_orders_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 AUTO_INCREMENT=100001`,
  `CREATE TABLE IF NOT EXISTS order_items (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT NOT NULL,
    product_id VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    price INT NOT NULL,
    qty INT NOT NULL,
    CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS product_images (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    mime VARCHAR(64) NOT NULL,
    data MEDIUMBLOB NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS settings (
    k VARCHAR(64) NOT NULL PRIMARY KEY,
    v TEXT NOT NULL,
    updated_by VARCHAR(255) NOT NULL DEFAULT '',
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS sessions (
    sid VARCHAR(128) NOT NULL PRIMARY KEY,
    data MEDIUMTEXT NOT NULL,
    expires BIGINT NOT NULL,
    KEY idx_sessions_expires (expires)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
]

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function migrate() {
  const p = getPool()
  let lastErr
  for (let i = 0; i < 60; i++) {
    try { await p.query('SELECT 1'); lastErr = null; break } catch (e) { lastErr = e; console.log('Čekám na databázi: ' + e.message); await sleep(2000) }
  }
  if (lastErr) throw lastErr
  for (const sql of SCHEMA) await p.query(sql)
  const [[{ n }]] = await p.query('SELECT COUNT(*) AS n FROM products')
  if (n === 0) {
    const file = path.join(__dirname, 'data', 'products.json')
    if (fs.existsSync(file)) {
      const items = JSON.parse(fs.readFileSync(file, 'utf-8'))
      let order = 0
      for (const it of items) {
        await p.query(
          'INSERT INTO products (id,name,category,price,image,description,details,featured,sort_order) VALUES (?,?,?,?,?,?,?,?,?)',
          [it.id, it.name, it.category, it.price, it.image || '', it.description || '', JSON.stringify(it.details || []), it.featured ? 1 : 0, order++])
      }
      console.log('Importováno produktů z data/products.json: ' + items.length)
    }
  }
}

function rowToProduct(r) {
  let details = r.details
  if (typeof details === 'string') { try { details = JSON.parse(details) } catch { details = [] } }
  return { id: r.id, name: r.name, category: r.category, price: r.price, image: r.image, description: r.description, details: details || [], featured: !!r.featured }
}

async function listProducts() {
  const [rows] = await getPool().query('SELECT * FROM products ORDER BY sort_order, id')
  return rows.map(rowToProduct)
}
async function getProduct(id) {
  const [rows] = await getPool().query('SELECT * FROM products WHERE id=?', [id])
  return rows[0] ? rowToProduct(rows[0]) : null
}
async function getProducts(ids) {
  if (!ids.length) return []
  const [rows] = await getPool().query('SELECT * FROM products WHERE id IN (?)', [ids])
  return rows.map(rowToProduct)
}
async function updateProduct(id, f) {
  await getPool().query('UPDATE products SET name=?, price=?, description=?, details=?, image=? WHERE id=?',
    [f.name, f.price, f.description, JSON.stringify(f.details), f.image, id])
}

async function saveImage(mime, data) {
  const [r] = await getPool().query('INSERT INTO product_images (mime,data) VALUES (?,?)', [mime, data])
  return r.insertId
}
async function getImage(id) {
  const [rows] = await getPool().query('SELECT mime,data FROM product_images WHERE id=?', [id])
  return rows[0] || null
}

async function getSettings() {
  const [rows] = await getPool().query('SELECT k, v FROM settings')
  return Object.fromEntries(rows.map(r => [r.k, r.v]))
}
async function saveSettings(obj, by) {
  for (const [k, v] of Object.entries(obj)) {
    await getPool().query('INSERT INTO settings (k,v,updated_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_by=VALUES(updated_by)', [k, String(v), by || ''])
  }
}

module.exports = { getSettings, saveSettings, saveImage, getImage, getPool, migrate, listProducts, getProduct, getProducts, updateProduct, SCHEMA }
