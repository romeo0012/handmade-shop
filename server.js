const express = require('express')
const session = require('express-session')
const path = require('path')
const fs = require('fs')
const multer = require('multer')

const app = express()
const PORT = process.env.PORT || 3001

const uploadDir = path.join(__dirname, 'public', 'uploads')
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true })

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname)
    cb(null, Date.now() + '-' + Math.round(Math.random() * 1e9) + ext)
  },
})
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } })

app.set('view engine', 'ejs')
app.set('views', path.join(__dirname, 'views'))
app.use(express.static(path.join(__dirname, 'public')))
app.use(express.urlencoded({ extended: true }))
app.use(session({
  secret: 'handmade-shop-secret',
  resave: false,
  saveUninitialized: true,
}))

const products = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'products.json'), 'utf-8'))

app.get('/', (req, res) => {
  const bags = products.filter(p => p.category === 'bag')
  const knits = products.filter(p => p.category === 'knit')
  res.render('index', { bags, knits, cart: req.session.cart || [] })
})

app.get('/product/:id', (req, res) => {
  const product = products.find(p => p.id === req.params.id)
  if (!product) return res.redirect('/')
  res.render('product', { product, cart: req.session.cart || [] })
})

app.post('/cart/add', (req, res) => {
  const { id, qty } = req.body
  const product = products.find(p => p.id === id)
  if (!product) return res.redirect('/')

  if (!req.session.cart) req.session.cart = []
  const existing = req.session.cart.find(item => item.id === id)
  if (existing) {
    existing.qty += parseInt(qty) || 1
  } else {
    req.session.cart.push({ id: product.id, name: product.name, price: product.price, image: product.image, qty: parseInt(qty) || 1 })
  }
  res.redirect('/cart')
})

app.post('/cart/update', (req, res) => {
  const { id, qty } = req.body
  if (!req.session.cart) return res.redirect('/cart')
  const item = req.session.cart.find(i => i.id === id)
  if (item) {
    const newQty = parseInt(qty)
    if (newQty > 0) item.qty = newQty
    else req.session.cart = req.session.cart.filter(i => i.id !== id)
  }
  res.redirect('/cart')
})

app.post('/cart/remove', (req, res) => {
  const { id } = req.body
  if (req.session.cart) {
    req.session.cart = req.session.cart.filter(i => i.id !== id)
  }
  res.redirect('/cart')
})

app.get('/cart', (req, res) => {
  const cart = req.session.cart || []
  const total = cart.reduce((sum, i) => sum + i.price * i.qty, 0)
  res.render('cart', { cart, total })
})

app.get('/contact', (req, res) => {
  res.render('contact', { cart: req.session.cart || [] })
})

app.post('/order', (req, res) => {
  req.session.cart = []
  res.render('order-success', { cart: [] })
})

function saveProducts() {
  fs.writeFileSync(path.join(__dirname, 'data', 'products.json'), JSON.stringify(products, null, 2))
}

app.get('/admin', (req, res) => {
  res.render('admin', { products, cart: req.session.cart || [] })
})

app.get('/admin/product/:id', (req, res) => {
  const product = products.find(p => p.id === req.params.id)
  if (!product) return res.redirect('/admin')
  res.render('admin-product', { product, cart: req.session.cart || [] })
})

app.post('/admin/product/:id', upload.single('photo'), (req, res) => {
  const product = products.find(p => p.id === req.params.id)
  if (!product) return res.redirect('/admin')

  if (req.file) product.image = '/uploads/' + req.file.filename
  if (req.body.name) product.name = req.body.name
  if (req.body.description) product.description = req.body.description
  if (req.body.price) product.price = parseInt(req.body.price)
  if (req.body.details) product.details = req.body.details.split('\n').filter(Boolean)

  saveProducts()
  res.redirect('/admin/product/' + product.id)
})

app.listen(PORT, () => console.log('Handmade Shop running on http://localhost:' + PORT))
