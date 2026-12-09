import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import { connectDB } from './src/config/db.js'
import { seedAdmin } from './src/utils/seedAdmin.js'
import { migrateReturnCases } from './src/utils/migrateReturnCases.js'
import productRoutes from './src/routes/products.js'
import categoryRoutes from './src/routes/categories.js'
import authRoutes from './src/routes/auth.js'
import uploadRoutes from './src/routes/upload.js'
import orderRoutes from './src/routes/orders.js'
import emailTestRoutes from './src/routes/emailTest.js'
import deviceRoutes from './src/routes/Devices.js'
import boxRoutes from './src/routes/boxes.js'
import salesRoutes from './src/routes/sales.js'
import customerRoutes from './src/routes/customers.js'
import crmSettingsRoutes from './src/routes/crmSettings.js'
import paymentRoutes from './src/routes/payments.js'
import transferRoutes from './src/routes/transfers.js'
import returnRoutes from './src/routes/returns.js'
import reportRoutes from './src/routes/reports.js'
import adminUserRoutes from './src/routes/adminUsers.js'
import staffRoutes from './src/routes/staff.js'
import integrationRoutes from './src/routes/integrations.js'
import historicalImportRoutes from './src/routes/historicalImports.js'


dotenv.config()

const app = express()

// ─── Strip any CORS headers added by anything upstream
app.use((req, res, next) => {
  res.removeHeader('Access-Control-Allow-Origin')
  res.removeHeader('Access-Control-Allow-Credentials')
  res.removeHeader('Access-Control-Allow-Methods')
  res.removeHeader('Access-Control-Allow-Headers')
  next()
})

// RFC 1918 addresses only: 10.x, 172.16-31.x, 192.168.x, with any dev port.
const PRIVATE_ORIGIN =
  /^https?:\/\/(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      if (/^http:\/\/localhost:\d+$/.test(origin)) {
        return callback(null, true)
      }
      // A phone or another machine on the same Wi-Fi reaches the dev server by its
      // private address (e.g. http://192.168.1.20:5173), never by localhost.
      if (PRIVATE_ORIGIN.test(origin)) return callback(null, true)
      // Split comma-separated CLIENT_URL and check against the list
      const allowedOrigins = (process.env.CLIENT_URL || '').split(',').map((url) => url.trim())
      if (allowedOrigins.includes(origin)) return callback(null, true)
      callback(new Error(`Origin ${origin} not allowed`))
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
)

app.options('*', cors())

app.use(express.json({ limit: '5mb' }))
app.use(express.urlencoded({ extended: true }))

// ─── Static files (uploads)
app.use('/uploads', express.static('uploads'))

// ─── Health
app.get('/', (req, res) => {
  res.json({ ok: true, service: 'Shezz Traders API', version: '1.0.0' })
})

app.get('/api/health', (req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() })
})

// ─── Routes
app.use('/api/admin/users', adminUserRoutes)
app.use('/api/admin', authRoutes)
app.use('/api/products', productRoutes)
app.use('/api/categories', categoryRoutes)
app.use('/api/upload', uploadRoutes)
app.use('/api/orders', orderRoutes)
app.use('/api/test-email', emailTestRoutes)
app.use('/api/devices', deviceRoutes)    
app.use('/api/boxes', boxRoutes)            // with the other routes
app.use('/api/sales', salesRoutes)
app.use('/api/customers', customerRoutes)
app.use('/api/crm-settings', crmSettingsRoutes)
app.use('/api/payments', paymentRoutes)
app.use('/api/transfers', transferRoutes)
app.use('/api/returns', returnRoutes)
app.use('/api/reports', reportRoutes)
app.use('/api/staff', staffRoutes)
app.use('/api/integrations', integrationRoutes)
// Historical migration: separate from every live stock route on purpose.
app.use('/api/imports/historical', historicalImportRoutes)

// ─── 404
app.use((req, res) => {
  res.status(404).json({ ok: false, message: 'Route not found' })
})

// ─── Errors
app.use((err, req, res, next) => {
  console.error('❌ Server error:', err.message)
  res.status(err.status || 500).json({
    ok: false,
    message: err.message || 'Internal server error',
  })
})

const PORT = process.env.PORT || 5000

const start = async () => {
  try {
    await connectDB()
    await seedAdmin()
    // Old single-device return cases become one-device lists. Never blocks startup.
    await migrateReturnCases().catch((err) => console.error('⚠️ Return case upgrade skipped:', err.message))
    app.listen(PORT, () => {
      console.log(`\n🚀 Server running on http://localhost:${PORT}`)
      console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`)
      console.log(`   Accepting localhost:* origins\n`)
    })
  } catch (err) {
    console.error('❌ Failed to start server:', err.message)
    process.exit(1)
  }
}

start()
