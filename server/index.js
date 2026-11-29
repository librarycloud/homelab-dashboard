import crypto from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import 'dotenv/config'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { pool, query, isDbConfigured, missingDbEnv } from './db.js'
import { checkVersion, refreshServiceStatus, mapConcurrent } from './serviceChecks.js'
import { listContainers } from './dockerClient.js'
import { refreshDomainInfo } from './domainChecks.js'
import { runMigrations } from './migrate.js'
import { sendTestMessage, getNotificationLogs, checkAndSendAllNotifications } from './notifications.js'

const app = express()
const port = process.env.API_PORT || 3000
const defaultSessionTtlHours = 24
const sessionCache = new Map()
let cachedSessionSecret = null
let adminPassword = process.env.ADMIN_PASSWORD
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const clientDist = path.resolve(__dirname, '../dist')
const clientIndexPath = path.join(clientDist, 'index.html')

function trustProxySetting(value = 'loopback,linklocal,uniquelocal') {
  const entries = value.split(',').map((entry) => entry.trim()).filter(Boolean)
  if (entries.some((entry) => ['true', '*'].includes(entry.toLowerCase()))) {
    console.warn('TRUST_PROXY cannot trust every address; using safe local-network defaults')
    return ['loopback', 'linklocal', 'uniquelocal']
  }
  if (entries.length === 1 && ['false', 'off', '0'].includes(entries[0].toLowerCase())) return false
  return entries
}

app.set('trust proxy', trustProxySetting(process.env.TRUST_PROXY))
app.use(express.json())

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => part.trim().split('='))
    .filter(([key, value]) => key && value).map(([key, ...value]) => [key, decodeURIComponent(value.join('='))]))
}

function setSessionCookie(res, token, maxAge = defaultSessionTtlHours * 60 * 60 * 1000) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  res.setHeader('Set-Cookie', `homelab_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAge / 1000)}${secure}`)
}

async function getSessionSecret(forceRefresh = false) {
  if (!forceRefresh && cachedSessionSecret) {
    return cachedSessionSecret
  }
  const envSecret = process.env.SESSION_SECRET?.trim()
  if (envSecret && envSecret !== 'replace_with_a_long_random_value') {
    cachedSessionSecret = envSecret
    return cachedSessionSecret
  }
  if (!isDbConfigured) {
    if (!cachedSessionSecret) {
      cachedSessionSecret = crypto.randomBytes(32).toString('hex')
    }
    return cachedSessionSecret
  }
  try {
    const rows = await query('SELECT setting_value FROM `settings` WHERE setting_key = ?', ['session_secret'])
    if (rows.length > 0 && rows[0].setting_value) {
      try {
        const parsed = JSON.parse(rows[0].setting_value)
        cachedSessionSecret = typeof parsed === 'string' ? parsed : String(rows[0].setting_value)
      } catch {
        cachedSessionSecret = String(rows[0].setting_value)
      }
      return cachedSessionSecret
    }
    const newSecret = crypto.randomBytes(32).toString('hex')
    await query(
      'INSERT INTO `settings` (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
      ['session_secret', JSON.stringify(newSecret)]
    )
    cachedSessionSecret = newSecret
    return cachedSessionSecret
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') {
      console.error('Unable to read session_secret from settings table:', error.message)
    }
    if (!cachedSessionSecret) {
      cachedSessionSecret = crypto.randomBytes(32).toString('hex')
    }
    return cachedSessionSecret
  }
}

async function rotateSessionSecret() {
  sessionCache.clear()
  const newSecret = crypto.randomBytes(32).toString('hex')
  cachedSessionSecret = newSecret
  if (isDbConfigured) {
    try {
      await query(
        'INSERT INTO `settings` (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
        ['session_secret', JSON.stringify(newSecret)]
      )
    } catch (error) {
      console.error('Unable to update session_secret in settings table:', error.message)
    }
  }
  return newSecret
}

async function createSessionToken(username, ttlMs = defaultSessionTtlHours * 60 * 60 * 1000) {
  const secret = await getSessionSecret()
  const expiresAt = Date.now() + ttlMs
  const payload = JSON.stringify({
    u: username,
    exp: expiresAt,
    jti: crypto.randomBytes(12).toString('hex')
  })
  const payloadBase64 = Buffer.from(payload, 'utf8').toString('base64url')
  const signature = crypto.createHmac('sha256', secret).update(payloadBase64).digest('base64url')
  const token = `${payloadBase64}.${signature}`
  sessionCache.set(token, { username, expiresAt })
  return token
}

async function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null
  const cached = sessionCache.get(token)
  if (cached) {
    if (cached.expiresAt <= Date.now()) {
      sessionCache.delete(token)
      return null
    }
    return cached
  }
  const dotIndex = token.indexOf('.')
  if (dotIndex <= 0) return null
  const payloadBase64 = token.slice(0, dotIndex)
  const signature = token.slice(dotIndex + 1)
  if (!payloadBase64 || !signature) return null

  const secret = await getSessionSecret()
  if (!secret) return null

  const expectedSignature = crypto.createHmac('sha256', secret).update(payloadBase64).digest('base64url')
  const sigBuffer = Buffer.from(signature)
  const expBuffer = Buffer.from(expectedSignature)
  if (sigBuffer.length !== expBuffer.length || !crypto.timingSafeEqual(sigBuffer, expBuffer)) {
    return null
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8'))
    if (!payload || typeof payload !== 'object') return null
    if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null
    if (!payload.u || typeof payload.u !== 'string') return null
    const session = { username: payload.u, expiresAt: payload.exp }
    sessionCache.set(token, session)
    return session
  } catch {
    return null
  }
}

async function requireAuth(req, res, next) {
  const token = parseCookies(req.headers.cookie).homelab_session
  if (!token) return res.status(401).json({ message: '请先登录' })
  const session = await verifySessionToken(token)
  if (!session) {
    sessionCache.delete(token)
    return res.status(401).json({ message: '请先登录' })
  }
  req.user = session
  next()
}

const serviceColumns = `id, name, description, category, icon, status,
  sort_order,
  github_url, lan_url, wan_url, local_path, version_type,
  NULLIF(local_version, 'null') AS local_version, NULLIF(remote_version, 'null') AS remote_version, version_status,
  docker_enabled, docker_name, docker_image, docker_status,
  docker_health, docker_restart_count, docker_last_check_at, frp_username, frp_password,
  favorite, notes, last_check_at, created_at, updated_at`

const textFields = ['description', 'category', 'github_url', 'lan_url', 'wan_url', 'local_path', 'local_version', 'remote_version', 'docker_name', 'docker_image', 'docker_health', 'frp_username', 'frp_password', 'notes']
const serviceIcons = new Set(['Monitor', 'Platform', 'Avatar', 'UserFilled', 'DataAnalysis', 'DataBoard', 'PieChart', 'Odometer', 'Cpu', 'Connection', 'House', 'Grid', 'Folder', 'FolderOpened', 'Picture', 'Camera', 'Calendar', 'Lock', 'Key', 'User', 'Message', 'Bell', 'Headset', 'Link', 'Share', 'Document', 'CopyDocument', 'Files', 'Download', 'Upload', 'AlarmClock', 'Film', 'VideoCamera', 'VideoCameraFilled', 'ShoppingCart', 'Coin', 'Tools', 'Setting', 'Management', 'Tickets', 'Box', 'Wallet', 'ArrowDown', 'ArrowUp', 'Operation', 'VideoPlay', 'Goods', 'TrendCharts', 'CircleCheck', 'Warning', 'InfoFilled'])
const numericFields = {
  status: [0, 1, 2, 3, 4],
  version_type: [0, 1, 2, 3, 4, 5],
  version_status: [0, 1, 2, 3],
  docker_status: [0, 1, 2, 3, 4]
}
const settingKeys = ['site_name', 'site_subtitle', 'primary_color', 'checking_enabled', 'check_interval', 'version_checking_enabled', 'version_check_interval_hours', 'version_check_interval', 'session_ttl_hours', 'notifications', 'telegram', 'service_categories']
const defaultSettings = Object.freeze({
  siteName: 'HomeLab',
  siteSubtitle: 'CONTROL CENTER',
  primaryColor: '#42d3b2',
  checking: true,
  checkInterval: 30,
  versionChecking: true,
  versionCheckInterval: 1,
  sessionTtlHours: defaultSessionTtlHours,
  notifications: { error: true, update: true, docker: false },
  telegram: {
    enabled: false,
    botToken: '',
    chatId: '',
    notifyReminders: true,
    notifyDomains: true,
    notifyServices: false,
    remindIntervalDays: 1
  },
  categories: ['监控', '存储', '媒体', '开发', '网络', '安全']
})

function cloneDefaultSettings() {
  return {
    ...defaultSettings,
    notifications: { ...defaultSettings.notifications },
    telegram: { ...defaultSettings.telegram },
    categories: [...defaultSettings.categories]
  }
}

function normalizeSettingText(value, fallback) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
  return text || fallback
}

function normalizePrimaryColor(value) {
  const color = String(value ?? '').trim()
  return /^#[\da-f]{6}$/i.test(color) ? color.toLowerCase() : defaultSettings.primaryColor
}

function normalizeCategories(value) {
  if (!Array.isArray(value)) return [...defaultSettings.categories]
  return [...new Set(value.map((item) => String(item ?? '').trim().slice(0, 50)).filter(Boolean))].slice(0, 50)
}

function normalizeTelegramSettings(value = {}) {
  const tg = value && typeof value === 'object' ? value : {}
  return {
    enabled: typeof tg.enabled === 'boolean' ? tg.enabled : defaultSettings.telegram.enabled,
    botToken: typeof tg.botToken === 'string' ? tg.botToken.trim() : defaultSettings.telegram.botToken,
    chatId: typeof tg.chatId === 'string' || typeof tg.chatId === 'number' ? String(tg.chatId).trim() : defaultSettings.telegram.chatId,
    notifyReminders: typeof tg.notifyReminders === 'boolean' ? tg.notifyReminders : defaultSettings.telegram.notifyReminders,
    notifyDomains: typeof tg.notifyDomains === 'boolean' ? tg.notifyDomains : defaultSettings.telegram.notifyDomains,
    notifyServices: typeof tg.notifyServices === 'boolean' ? tg.notifyServices : defaultSettings.telegram.notifyServices,
    remindIntervalDays: [1, 2, 3, 7, 14, 30].includes(Number(tg.remindIntervalDays)) ? Number(tg.remindIntervalDays) : defaultSettings.telegram.remindIntervalDays
  }
}

function normalizeSettings(value = {}) {
  const notifications = value.notifications && typeof value.notifications === 'object' ? value.notifications : {}
  return {
    siteName: normalizeSettingText(value.siteName, defaultSettings.siteName),
    siteSubtitle: normalizeSettingText(value.siteSubtitle, defaultSettings.siteSubtitle),
    primaryColor: normalizePrimaryColor(value.primaryColor),
    checking: typeof value.checking === 'boolean' ? value.checking : defaultSettings.checking,
    checkInterval: Number.isInteger(Number(value.checkInterval)) && Number(value.checkInterval) >= 1 && Number(value.checkInterval) <= 1440 ? Number(value.checkInterval) : defaultSettings.checkInterval,
    versionChecking: typeof value.versionChecking === 'boolean' ? value.versionChecking : defaultSettings.versionChecking,
    versionCheckInterval: Number.isInteger(Number(value.versionCheckInterval)) && Number(value.versionCheckInterval) >= 1 && Number(value.versionCheckInterval) <= 168 ? Number(value.versionCheckInterval) : defaultSettings.versionCheckInterval,
    sessionTtlHours: Number.isInteger(Number(value.sessionTtlHours)) && Number(value.sessionTtlHours) >= 1 && Number(value.sessionTtlHours) <= 720 ? Number(value.sessionTtlHours) : defaultSettings.sessionTtlHours,
    notifications: {
      error: typeof notifications.error === 'boolean' ? notifications.error : defaultSettings.notifications.error,
      update: typeof notifications.update === 'boolean' ? notifications.update : defaultSettings.notifications.update,
      docker: typeof notifications.docker === 'boolean' ? notifications.docker : defaultSettings.notifications.docker
    },
    telegram: normalizeTelegramSettings(value.telegram),
    categories: normalizeCategories(value.categories)
  }
}

function parseSettingValue(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}

let cachedSettings = null

async function readSettings(forceRefresh = false) {
  if (!forceRefresh && cachedSettings) {
    return cachedSettings
  }
  const rows = await query(`SELECT setting_key, setting_value FROM \`settings\` WHERE setting_key IN (${settingKeys.map(() => '?').join(', ')})`, settingKeys)
  const values = Object.fromEntries(rows.map((row) => [row.setting_key, parseSettingValue(row.setting_value, undefined)]))
  cachedSettings = normalizeSettings({
    siteName: values.site_name,
    siteSubtitle: values.site_subtitle,
    primaryColor: values.primary_color,
    checking: values.checking_enabled,
    checkInterval: values.check_interval,
    versionChecking: values.version_checking_enabled,
    versionCheckInterval: values.version_check_interval_hours ?? ({ 30: 1, 60: 1, 180: 3 }[Number(values.version_check_interval)] || values.version_check_interval),
    sessionTtlHours: values.session_ttl_hours,
    notifications: values.notifications,
    telegram: values.telegram,
    categories: values.service_categories
  })
  return cachedSettings
}

function settingsPayload(body, current) {
  const next = cloneDefaultSettings()
  Object.assign(next, current)
  if (body.siteName !== undefined) next.siteName = body.siteName
  if (body.siteSubtitle !== undefined) next.siteSubtitle = body.siteSubtitle
  if (body.primaryColor !== undefined) next.primaryColor = body.primaryColor
  if (body.checking !== undefined) next.checking = body.checking
  if (body.checkInterval !== undefined) next.checkInterval = body.checkInterval
  if (body.versionChecking !== undefined) next.versionChecking = body.versionChecking
  if (body.versionCheckInterval !== undefined) next.versionCheckInterval = body.versionCheckInterval
  if (body.sessionTtlHours !== undefined) next.sessionTtlHours = body.sessionTtlHours
  if (body.notifications !== undefined) next.notifications = { ...current.notifications, ...body.notifications }
  if (body.telegram !== undefined) next.telegram = { ...current.telegram, ...body.telegram }
  if (body.categories !== undefined) next.categories = body.categories
  return normalizeSettings(next)
}

async function writeSettings(settings) {
  const values = [
    ['site_name', settings.siteName],
    ['site_subtitle', settings.siteSubtitle],
    ['primary_color', settings.primaryColor],
    ['checking_enabled', settings.checking],
    ['check_interval', settings.checkInterval],
    ['version_checking_enabled', settings.versionChecking],
    ['version_check_interval_hours', settings.versionCheckInterval],
    ['session_ttl_hours', settings.sessionTtlHours],
    ['notifications', settings.notifications],
    ['telegram', settings.telegram],
    ['service_categories', settings.categories]
  ]
  await query(
    `INSERT INTO \`settings\` (setting_key, setting_value) VALUES ${values.map(() => '(?, ?)').join(', ')} ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    values.flatMap(([key, value]) => [key, JSON.stringify(value)])
  )
  cachedSettings = settings
}

let scheduledVersionCheckRunning = false
let lastScheduledVersionCheckAt = 0

async function runScheduledVersionCheck() {
  if (scheduledVersionCheckRunning) return
  scheduledVersionCheckRunning = true
  try {
    const settings = await readSettings()
    if (!settings.versionChecking) return
    const intervalMs = Number(settings.versionCheckInterval) * 60 * 60 * 1000
    if (Date.now() - lastScheduledVersionCheckAt < intervalMs) return
    lastScheduledVersionCheckAt = Date.now()
    const services = await query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`)
    const targetServices = services.filter((service) => service.version_type !== 0)
    await mapConcurrent(targetServices, 3, async (service) => {
      try {
        const update = await checkVersion(service)
        const columns = Object.keys(update)
        if (columns.length) {
          await query(`UPDATE services SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), service.id])
        }
      } catch (error) {
        await query('UPDATE services SET version_status = 3, last_check_at = ? WHERE id = ?', [new Date(), service.id]).catch(() => {})
        console.warn(`Scheduled version check failed for service ${service.id}:`, error.message)
      }
    })
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE' && error.code !== 'DATABASE_NOT_CONFIGURED') {
      console.error('Scheduled version check unavailable:', error.message)
    }
  } finally {
    scheduledVersionCheckRunning = false
  }
}

const versionCheckTimer = setInterval(() => { void runScheduledVersionCheck() }, 60 * 1000)
versionCheckTimer.unref?.()

function servicePayload(body) {
  const payload = {}
  if (typeof body.name === 'string') payload.name = body.name.trim()
  if (body.icon !== undefined && serviceIcons.has(body.icon)) payload.icon = body.icon
  for (const field of textFields) if (body[field] !== undefined) payload[field] = String(body[field]).trim() || null
  for (const [field, allowed] of Object.entries(numericFields)) {
    const value = Number(body[field])
    if (body[field] !== undefined && Number.isInteger(value) && allowed.includes(value)) payload[field] = value
  }
  if (body.docker_enabled !== undefined) payload.docker_enabled = Boolean(body.docker_enabled)
  if (body.favorite !== undefined) payload.favorite = Boolean(body.favorite)
  if (body.sort_order !== undefined) {
    const order = Number(body.sort_order)
    if (Number.isInteger(order)) payload.sort_order = order
  }
  if (body.docker_restart_count !== undefined) {
    const count = Number(body.docker_restart_count)
    if (Number.isInteger(count) && count >= 0) payload.docker_restart_count = count
  }
  return payload
}

const domainColumns = `id, domain_name, category, sort_order, expiration_date, registrar_name, registrar_url, dns_provider_name, dns_provider_url, notes, auto_update, last_check_at, created_at, updated_at`

function normalizeDomainName(raw) {
  let value = String(raw ?? '').trim().toLowerCase()
  value = value.replace(/^https?:\/\//i, '').split(/[/?#]/)[0].split(':')[0].replace(/\.+$/, '').trim()
  return value.slice(0, 255)
}

function normalizeOptionalText(value, maxLen) {
  if (value === null || value === undefined) return null
  const trimmed = String(value).trim()
  return trimmed ? trimmed.slice(0, maxLen) : null
}

function domainPayload(body) {
  const payload = {}
  if (body.domain_name !== undefined) payload.domain_name = normalizeDomainName(body.domain_name)
  if (body.category !== undefined) payload.category = normalizeOptionalText(body.category, 50)
  if (body.registrar_name !== undefined) payload.registrar_name = normalizeOptionalText(body.registrar_name, 255)
  if (body.registrar_url !== undefined) payload.registrar_url = normalizeOptionalText(body.registrar_url, 500)
  if (body.dns_provider_name !== undefined) payload.dns_provider_name = normalizeOptionalText(body.dns_provider_name, 500)
  if (body.dns_provider_url !== undefined) payload.dns_provider_url = normalizeOptionalText(body.dns_provider_url, 500)
  if (body.notes !== undefined) payload.notes = typeof body.notes === 'string' ? body.notes.trim() || null : null
  if (body.expiration_date !== undefined) {
    if (!body.expiration_date) {
      payload.expiration_date = null
    } else {
      const parsedDate = new Date(body.expiration_date)
      if (!Number.isNaN(parsedDate.getTime())) payload.expiration_date = parsedDate
    }
  }
  if (body.auto_update !== undefined) payload.auto_update = Boolean(body.auto_update)
  if (body.sort_order !== undefined) {
    const order = Number(body.sort_order)
    if (Number.isInteger(order)) payload.sort_order = order
  }
  return payload
}

let scheduledDomainCheckRunning = false
async function runScheduledDomainCheck() {
  if (scheduledDomainCheckRunning) return
  try {
    scheduledDomainCheckRunning = true
    // Get domains that haven't been checked in the last 24 hours and have auto_update enabled
    const domains = await query(`SELECT ${domainColumns} FROM domains WHERE auto_update = 1 AND (last_check_at IS NULL OR last_check_at < DATE_SUB(NOW(), INTERVAL 24 HOUR))`)
    await mapConcurrent(domains, 2, async (domain) => {
      try {
        const update = await refreshDomainInfo(domain)
        const columns = Object.keys(update)
        if (columns.length) {
          await query(`UPDATE domains SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), domain.id])
        }
      } catch (error) {
        console.warn(`Scheduled domain check failed for ${domain.domain_name}:`, error.message)
      }
    })
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE' && error.code !== 'DATABASE_NOT_CONFIGURED') {
      console.error('Scheduled domain check unavailable:', error.message)
    }
  } finally {
    scheduledDomainCheckRunning = false
  }
}

const domainCheckTimer = setInterval(() => { void runScheduledDomainCheck() }, 60 * 60 * 1000)
domainCheckTimer.unref?.()

let scheduledNotificationRunning = false
async function runScheduledNotifications() {
  if (scheduledNotificationRunning) return
  try {
    scheduledNotificationRunning = true
    const settings = await readSettings()
    await checkAndSendAllNotifications(settings)
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE' && error.code !== 'DATABASE_NOT_CONFIGURED') {
      console.error('Scheduled notification error:', error.message)
    }
  } finally {
    scheduledNotificationRunning = false
  }
}

const notificationTimer = setInterval(() => { void runScheduledNotifications() }, 30 * 60 * 1000)
notificationTimer.unref?.()

function sendDatabaseError(res, error) {
  console.error(error)
  if (error.code === 'DATABASE_NOT_CONFIGURED') {
    return res.status(503).json({
      code: 'DATABASE_NOT_CONFIGURED',
      message: error.message || '数据库未配置，请在 .env 中配置数据库环境变量。'
    })
  }
  const migrationErrors = ['ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_DATA_TRUNCATED', 'WARN_DATA_TRUNCATED', 'ER_WRONG_VALUE']
  if (migrationErrors.includes(error.code)) {
    return res.status(409).json({
      code: 'DATABASE_MIGRATION_REQUIRED',
      message: '数据库状态字段仍是旧格式。请先执行 server/migrations/001_numeric_statuses.sql，然后重启服务。'
    })
  }
  if (error.code === 'ER_NO_SUCH_TABLE') {
    return res.status(503).json({
      code: 'DATABASE_SCHEMA_MISSING',
      message: '未找到 services 数据表。请先执行 server/schema.sql 初始化数据库。'
    })
  }
  return res.status(503).json({
    code: 'DATABASE_UNAVAILABLE',
    message: '无法连接或写入数据库，请检查 DB_HOST、DB_NAME、DB_USER、DB_PASSWORD 和数据库服务状态。'
  })
}

function verifyPassword(password) {
  if (!adminPassword || typeof password !== 'string') return false
  const expectedBuffer = Buffer.from(adminPassword)
  const actualBuffer = Buffer.from(password)
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer)
}

function positiveInteger(value, fallback) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function normalizeIp(address = '') {
  return String(address).replace(/^::ffff:/, '').slice(0, 45)
}

function loginRequestDetails(req) {
  const remoteAddress = normalizeIp(req.socket?.remoteAddress)
  const trustedChain = [...(req.ips || []).map(normalizeIp), remoteAddress].filter(Boolean)
  return {
    ipAddress: normalizeIp(req.ip || remoteAddress) || 'unknown',
    remoteAddress: remoteAddress || null,
    proxyChain: trustedChain.length > 1 ? trustedChain.join(', ').slice(0, 1000) : null,
    userAgent: typeof req.get('user-agent') === 'string' ? req.get('user-agent').slice(0, 500) : null
  }
}

async function recordLoginAttempt(req, { username, success, failureReason = null }) {
  const details = loginRequestDetails(req)
  try {
    await query(
      `INSERT INTO login_audit_logs
        (username, success, failure_reason, ip_address, remote_address, proxy_chain, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [String(username || '').slice(0, 100), success, failureReason, details.ipAddress, details.remoteAddress, details.proxyChain, details.userAgent]
    )
  } catch (error) {
    console.error('Unable to record login audit event:', error.message)
  }
}

const loginLimiter = rateLimit({
  windowMs: positiveInteger(process.env.LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  limit: positiveInteger(process.env.LOGIN_RATE_LIMIT_MAX, 10),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : ''
    if (req.rateLimit?.used === req.rateLimit?.limit + 1) {
      void recordLoginAttempt(req, { username, success: false, failureReason: 'rate_limited' })
    }
    res.status(429).json({ message: '登录尝试过于频繁，请稍后再试' })
  }
})

const passwordChangeLimiter = rateLimit({
  windowMs: positiveInteger(process.env.PASSWORD_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  limit: positiveInteger(process.env.PASSWORD_RATE_LIMIT_MAX, 5),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: '密码修改请求过于频繁，请稍后再试' }
})

const apiLimiter = rateLimit({
  windowMs: positiveInteger(process.env.API_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  limit: positiveInteger(process.env.API_RATE_LIMIT_MAX, 1000),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: '请求过于频繁，请稍后再试' }
})

const spaFallbackLimiter = rateLimit({
  windowMs: positiveInteger(process.env.SPA_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  limit: positiveInteger(process.env.SPA_RATE_LIMIT_MAX, 600),
  standardHeaders: 'draft-8',
  legacyHeaders: false
})

app.use('/api', apiLimiter)

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : ''
  if (!process.env.ADMIN_USERNAME || !adminPassword) {
    void recordLoginAttempt(req, { username, success: false, failureReason: 'auth_not_configured' })
    return res.status(503).json({ message: '管理员登录尚未配置，请设置 ADMIN_USERNAME 和 ADMIN_PASSWORD' })
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (username !== process.env.ADMIN_USERNAME || !password || !verifyPassword(password)) {
    void recordLoginAttempt(req, { username, success: false, failureReason: 'invalid_credentials' })
    return res.status(401).json({ message: '用户名或密码错误' })
  }
  let sessionTtlHours = defaultSessionTtlHours
  try {
    sessionTtlHours = (await readSettings()).sessionTtlHours
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') console.error('Unable to read session settings:', error.message)
  }
  const sessionTtl = sessionTtlHours * 60 * 60 * 1000
  const token = await createSessionToken(username, sessionTtl)
  setSessionCookie(res, token, sessionTtl)
  void recordLoginAttempt(req, { username, success: true })
  res.json({ ok: true, user: { username } })
})

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ authenticated: true, user: { username: req.user.username } }))

app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).homelab_session
  if (token) sessionCache.delete(token)
  setSessionCookie(res, '', 0)
  res.json({ ok: true })
})

app.get('/api/settings', async (_req, res) => {
  try {
    res.json(await readSettings())
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ message: '设置表尚未创建，请执行 server/migrations/005_app_settings.sql' })
    }
    sendDatabaseError(res, error)
  }
})

app.put('/api/settings', requireAuth, async (req, res) => {
  try {
    const settings = settingsPayload(req.body || {}, await readSettings())
    await writeSettings(settings)
    res.json(settings)
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ message: '设置表尚未创建，请执行 server/migrations/005_app_settings.sql' })
    }
    sendDatabaseError(res, error)
  }
})

app.post('/api/notifications/test', requireAuth, async (req, res) => {
  try {
    const currentSettings = await readSettings()
    const botToken = req.body?.botToken || currentSettings.telegram?.botToken
    const chatId = req.body?.chatId || currentSettings.telegram?.chatId
    const result = await sendTestMessage({ botToken, chatId })
    res.json(result)
  } catch (error) {
    res.status(400).json({ message: error.message || '发送测试消息失败' })
  }
})

app.get('/api/notifications/logs', requireAuth, async (req, res) => {
  try {
    const limit = Number(req.query?.limit) || 20
    const logs = await getNotificationLogs(limit)
    res.json(logs)
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/auth/password', passwordChangeLimiter, requireAuth, async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : ''
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : ''
  if (!verifyPassword(currentPassword)) return res.status(400).json({ message: '当前密码错误' })
  if (newPassword.length < 8) return res.status(400).json({ message: '新密码至少需要 8 位' })
  adminPassword = newPassword
  process.env.ADMIN_PASSWORD = adminPassword
  try {
    const envPath = path.resolve(__dirname, '../.env')
    const existing = await readFile(envPath, 'utf8').catch(() => '')
    const escapedPassword = adminPassword.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const passwordLine = `ADMIN_PASSWORD="${escapedPassword}"`
    const next = existing.match(/^ADMIN_PASSWORD=.*$/m)
      ? existing.replace(/^ADMIN_PASSWORD=.*$/m, passwordLine)
      : `${existing}${existing.endsWith('\n') || !existing ? '' : '\n'}${passwordLine}\n`
    await writeFile(envPath, next, 'utf8')
  } catch (error) {
    console.error('Unable to persist ADMIN_PASSWORD:', error.message)
  }
  await rotateSessionSecret()
  let sessionTtlHours = defaultSessionTtlHours
  try {
    sessionTtlHours = (await readSettings()).sessionTtlHours
  } catch {}
  const sessionTtl = sessionTtlHours * 60 * 60 * 1000
  const token = await createSessionToken(req.user.username, sessionTtl)
  setSessionCookie(res, token, sessionTtl)
  res.json({ ok: true, message: '密码已更新' })
})

app.get('/api/system/info', requireAuth, async (_req, res) => {
  let database = 'offline'
  try { await query('SELECT 1 AS connected'); database = 'connected' } catch {}
  res.json({ appVersion: '0.1.0', nodeVersion: process.version, platform: process.platform, uptime: process.uptime(), database, apiPort: port })
})

app.get('/api/system/login-audit', requireAuth, async (req, res) => {
  const requestedLimit = Number(req.query.limit)
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 10) : 10
  try {
    const rows = await query(`SELECT id, username, success,
      failure_reason AS failureReason,
      ip_address AS ipAddress,
      remote_address AS remoteAddress,
      proxy_chain AS proxyChain,
      user_agent AS userAgent,
      created_at AS createdAt
      FROM login_audit_logs
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}`)
    res.json(rows.map((row) => ({ ...row, id: String(row.id), success: Boolean(row.success) })))
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ message: '登录日志表尚未创建，请执行 server/migrations/004_login_audit_logs.sql' })
    }
    sendDatabaseError(res, error)
  }
})

app.post('/api/system/restore', requireAuth, async (req, res) => {
  const { services: backupServices, mode = 'merge' } = req.body || {}
  if (!Array.isArray(backupServices)) {
    return res.status(400).json({ message: '备份数据格式不正确，缺少 services 数组' })
  }

  let connection
  let transactionStarted = false
  try {
    connection = await pool.getConnection()
    await connection.beginTransaction()
    transactionStarted = true

    if (mode === 'replace') {
      await connection.query('DELETE FROM services')
    }

    let restoredCount = 0
    for (const item of backupServices) {
      const payload = servicePayload(item)
      if (!payload.name) continue

      if (mode === 'merge' && item.id) {
        const existingRows = await connection.query('SELECT id FROM services WHERE id = ?', [item.id])
        if (existingRows.length > 0) {
          const columns = Object.keys(payload)
          if (columns.length) {
            await connection.query(
              `UPDATE services SET ${columns.map((col) => `${col} = ?`).join(', ')} WHERE id = ?`,
              [...columns.map((col) => payload[col]), item.id]
            )
          }
          restoredCount += 1
          continue
        }
      }

      const columns = Object.keys(payload)
      if (columns.length) {
        await connection.query(
          `INSERT INTO services (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          columns.map((col) => payload[col])
        )
        restoredCount += 1
      }
    }

    await connection.commit()
    transactionStarted = false
    const currentServices = await connection.query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC, favorite DESC, updated_at DESC`)
    res.json({ ok: true, message: `成功恢复 ${restoredCount} 个服务配置`, services: currentServices })
  } catch (error) {
    if (transactionStarted) await connection.rollback().catch(() => {})
    sendDatabaseError(res, error)
  } finally {
    connection?.release()
  }
})

app.get('/api/dashboard', requireAuth, async (_req, res) => {
  try {
    const [summaryRows, services] = await Promise.all([
      query(`SELECT
        COUNT(*) AS services,
        SUM(status = 1) AS running,
        SUM(version_status = 2) AS updates,
        SUM(status = 3) AS errors
        FROM services`),
      query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`)
    ])
    res.json({ summary: summaryRows[0], services, lastSync: new Date().toISOString() })
  } catch (error) {
    console.error(error)
    res.status(503).json({ message: 'MariaDB 暂时不可用' })
  }
})

app.get('/api/services', requireAuth, async (_req, res) => {
  try {
    const services = await query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`)
    res.json(services)
  } catch (error) {
    console.error(error)
    res.status(503).json({ message: 'MariaDB 暂时不可用' })
  }
})

app.post('/api/services/refresh', requireAuth, async (_req, res) => {
  try {
    const services = await query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`)
    await mapConcurrent(services, 5, async (service) => {
      try {
        const update = await refreshServiceStatus(service)
        const columns = Object.keys(update)
        if (columns.length) {
          await query(`UPDATE services SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), service.id])
        }
      } catch (err) {
        console.warn(`Service status refresh failed for ${service.id}:`, err.message)
      }
    })
    res.json(await query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`))
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/services/:id/refresh', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid service ID' })

  try {
    const rows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [id])
    const service = rows[0]
    if (!service) return res.status(404).json({ message: 'Service not found' })

    const update = await refreshServiceStatus(service)
    const columns = Object.keys(update)
    if (columns.length) {
      await query(`UPDATE services SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), id])
    }
    const updatedRows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [id])
    res.json(updatedRows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.get('/api/docker/containers', requireAuth, async (_req, res) => {
  try {
    const containers = await listContainers()
    res.json({ available: true, containers })
  } catch (error) {
    res.json({
      available: false,
      reason: error.code || 'DOCKER_UNAVAILABLE',
      message: error.message || '无法连接 Docker 引擎',
      containers: []
    })
  }
})

app.post('/api/services', requireAuth, async (req, res) => {
  const service = servicePayload(req.body || {})
  if (!service.name) return res.status(400).json({ message: 'Service name is required' })

  try {
    const columns = Object.keys(service)
    const result = await query(
      `INSERT INTO services (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((column) => service[column])
    )
    const rows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [result.insertId])
    res.status(201).json(rows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.put('/api/services/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  const service = servicePayload(req.body || {})
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid service ID' })
  if (service.name !== undefined && !service.name) return res.status(400).json({ message: 'Service name is required' })
  const columns = Object.keys(service)
  if (!columns.length) return res.status(400).json({ message: 'No valid fields provided' })

  try {
    const result = await query(
      `UPDATE services SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`,
      [...columns.map((column) => service[column]), id]
    )
    if (!result.affectedRows) return res.status(404).json({ message: 'Service not found' })
    const rows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [id])
    res.json(rows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/services/reorder', requireAuth, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : []
  if (
    !ids.length ||
    ids.some((id) => !Number.isInteger(id) || id < 1) ||
    new Set(ids).size !== ids.length
  ) return res.status(400).json({ message: 'Invalid service order' })

  let connection
  let transactionStarted = false
  try {
    connection = await pool.getConnection()
    const existingRows = await connection.query('SELECT id FROM services')
    const existingIds = new Set(existingRows.map((row) => Number(row.id)))
    if (existingIds.size !== ids.length || ids.some((id) => !existingIds.has(id))) {
      return res.status(400).json({ message: 'Service order must include every service exactly once' })
    }

    await connection.beginTransaction()
    transactionStarted = true
    const caseSql = ids.map(() => 'WHEN id = ? THEN ?').join(' ')
    const caseParams = ids.flatMap((id, index) => [id, index])
    await connection.query(
      `UPDATE services SET sort_order = CASE ${caseSql} END WHERE id IN (${ids.map(() => '?').join(', ')})`,
      [...caseParams, ...ids]
    )
    await connection.commit()
    transactionStarted = false
    const services = await connection.query(`SELECT ${serviceColumns} FROM services ORDER BY sort_order ASC`)
    res.json(services)
  } catch (error) {
    if (transactionStarted) await connection.rollback().catch(() => {})
    sendDatabaseError(res, error)
  } finally {
    connection?.release()
  }
})

app.post('/api/services/:id/check-version', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid service ID' })

  try {
    const rows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [id])
    const service = rows[0]
    if (!service) return res.status(404).json({ message: 'Service not found' })

    let update
    try {
      update = await checkVersion(service)
    } catch (error) {
      await query('UPDATE services SET version_status = 3, last_check_at = ? WHERE id = ?', [new Date(), id])
      return res.status(422).json({ message: `版本检测失败：${error.message}` })
    }

    const columns = Object.keys(update)
    await query(`UPDATE services SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), id])
    const updatedRows = await query(`SELECT ${serviceColumns} FROM services WHERE id = ?`, [id])
    res.json(updatedRows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.delete('/api/services/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid service ID' })

  try {
    const result = await query('DELETE FROM services WHERE id = ?', [id])
    if (!result.affectedRows) return res.status(404).json({ message: 'Service not found' })
    res.status(204).end()
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

// === Domains API ===

import { getDicts, saveDicts } from './domainChecks.js'

function sanitizeDictRules(rules) {
  if (!Array.isArray(rules)) return []
  return rules
    .map((item) => {
      const keywords = Array.isArray(item?.keywords)
        ? item.keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)
        : String(item?.keywords || '').split(/[,，]/).map((k) => k.trim().toLowerCase()).filter(Boolean)
      const url = typeof item?.url === 'string' ? item.url.trim().slice(0, 500) : ''
      return { keywords: [...new Set(keywords)], url }
    })
    .filter((item) => item.keywords.length > 0 && item.url)
}

app.get('/api/domains/dict', requireAuth, async (req, res) => {
  try {
    const dicts = await getDicts()
    res.json(dicts)
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.put('/api/domains/dict', requireAuth, async (req, res) => {
  try {
    const { registrars, dnsProviders } = req.body || {}
    const sanitizedRegistrars = sanitizeDictRules(registrars)
    const sanitizedDns = sanitizeDictRules(dnsProviders)
    await saveDicts(sanitizedRegistrars, sanitizedDns)
    res.json({ success: true, registrars: sanitizedRegistrars, dnsProviders: sanitizedDns })
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.put('/api/domains/categories/rename', requireAuth, async (req, res) => {
  try {
    const oldName = String(req.body?.oldName || '').trim()
    const newName = String(req.body?.newName || '').trim().slice(0, 50)
    if (!oldName || !newName) return res.status(400).json({ message: '分类名称不能为空' })
    await query('UPDATE domains SET category = ? WHERE category = ?', [newName, oldName])
    res.json({ success: true })
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/domains/categories/delete', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim()
    if (!name) return res.status(400).json({ message: '分类名称不能为空' })
    await query('UPDATE domains SET category = NULL WHERE category = ?', [name])
    res.json({ success: true })
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.get('/api/domains', requireAuth, async (_req, res) => {
  try {
    const domains = await query(`SELECT ${domainColumns} FROM domains ORDER BY sort_order ASC, id ASC`)
    res.json(domains)
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return res.json([])
    sendDatabaseError(res, error)
  }
})

app.post('/api/domains', requireAuth, async (req, res) => {
  const domain = domainPayload(req.body || {})
  if (!domain.domain_name || !domain.domain_name.includes('.')) {
    return res.status(400).json({ message: '请输入有效的域名（例如 example.com）' })
  }

  try {
    if (domain.sort_order === undefined) {
      const maxRows = await query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM domains')
      domain.sort_order = Number(maxRows[0]?.next_order ?? 0)
    }

    const columns = Object.keys(domain)
    const result = await query(
      `INSERT INTO domains (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((column) => domain[column])
    )
    const rows = await query(`SELECT ${domainColumns} FROM domains WHERE id = ?`, [result.insertId])

    // Auto trigger initial check if auto_update is on; wait up to 5s so UI gets immediate results
    if (domain.auto_update !== false) {
      const initialRefresh = refreshDomainInfo(rows[0]).then(async (update) => {
        // Preserve any fields the user explicitly provided on creation
        for (const field of ['expiration_date', 'registrar_name', 'registrar_url', 'dns_provider_name', 'dns_provider_url']) {
          if (domain[field] != null) delete update[field]
        }
        const updateCols = Object.keys(update)
        if (updateCols.length) {
          await query(
            `UPDATE domains SET ${updateCols.map((column) => column + ' = ?').join(', ')} WHERE id = ?`,
            [...updateCols.map((column) => update[column]), result.insertId]
          )
        }
      }).catch((err) => {
        console.error(`Initial domain check failed for ${domain.domain_name}:`, err.message)
      })

      await Promise.race([initialRefresh, new Promise((resolve) => setTimeout(resolve, 5000))])
      const updatedRows = await query(`SELECT ${domainColumns} FROM domains WHERE id = ?`, [result.insertId])
      return res.status(201).json(updatedRows[0] || rows[0])
    }

    res.status(201).json(rows[0])
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: '域名已存在' })
    sendDatabaseError(res, error)
  }
})

app.put('/api/domains/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  const domain = domainPayload(req.body || {})
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid domain ID' })
  if (domain.domain_name !== undefined && (!domain.domain_name || !domain.domain_name.includes('.'))) {
    return res.status(400).json({ message: '请输入有效的域名（例如 example.com）' })
  }
  const columns = Object.keys(domain)
  if (!columns.length) return res.status(400).json({ message: 'No valid fields provided' })

  try {
    const result = await query(
      `UPDATE domains SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`,
      [...columns.map((column) => domain[column]), id]
    )
    if (!result.affectedRows) return res.status(404).json({ message: 'Domain not found' })
    const rows = await query(`SELECT ${domainColumns} FROM domains WHERE id = ?`, [id])
    res.json(rows[0])
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: '域名已存在' })
    sendDatabaseError(res, error)
  }
})

app.delete('/api/domains/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid domain ID' })

  try {
    const result = await query('DELETE FROM domains WHERE id = ?', [id])
    if (!result.affectedRows) return res.status(404).json({ message: 'Domain not found' })
    res.status(204).end()
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/domains/:id/refresh', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid domain ID' })

  try {
    const rows = await query(`SELECT ${domainColumns} FROM domains WHERE id = ?`, [id])
    const domain = rows[0]
    if (!domain) return res.status(404).json({ message: 'Domain not found' })

    const update = await refreshDomainInfo(domain)
    const columns = Object.keys(update)
    if (columns.length) {
      await query(`UPDATE domains SET ${columns.map((column) => column + ' = ?').join(', ')} WHERE id = ?`, [...columns.map((column) => update[column]), id])
    }
    
    const updatedRows = await query(`SELECT ${domainColumns} FROM domains WHERE id = ?`, [id])
    res.json(updatedRows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/domains/reorder', requireAuth, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : []
  if (!ids.length || ids.some((id) => !Number.isInteger(id) || id < 1) || new Set(ids).size !== ids.length) return res.status(400).json({ message: 'Invalid order' })

  let connection
  let transactionStarted = false
  try {
    connection = await pool.getConnection()
    const existingRows = await connection.query('SELECT id FROM domains')
    const existingIds = new Set(existingRows.map((row) => Number(row.id)))
    if (existingIds.size !== ids.length || ids.some((id) => !existingIds.has(id))) {
      return res.status(400).json({ message: '排序数据与当前域名列表不一致，请刷新后重试' })
    }

    await connection.beginTransaction()
    transactionStarted = true
    const caseSql = ids.map(() => 'WHEN id = ? THEN ?').join(' ')
    const caseParams = ids.flatMap((id, index) => [id, index])
    await connection.query(
      `UPDATE domains SET sort_order = CASE ${caseSql} END WHERE id IN (${ids.map(() => '?').join(', ')})`,
      [...caseParams, ...ids]
    )
    await connection.commit()
    transactionStarted = false
    const domains = await connection.query(`SELECT ${domainColumns} FROM domains ORDER BY sort_order ASC, id ASC`)
    res.json(domains)
  } catch (error) {
    if (transactionStarted) await connection.rollback().catch(() => {})
    sendDatabaseError(res, error)
  } finally {
    connection?.release()
  }
})

// === Reminders API ===

const reminderColumns = `id, title, description, category, recur_type, start_month, start_day, recur_month, recur_day, start_date, due_date, remind_days_before, status, last_completed_cycle, last_completed_at, action_url, action_label, sort_order, created_at, updated_at`

function parseApiDate(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim())
    if (match) {
      return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0)
    }
  }
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function reminderPayload(body) {
  const payload = {}
  if (typeof body.title === 'string') payload.title = body.title.trim()
  if (body.description !== undefined) payload.description = typeof body.description === 'string' ? body.description.trim() || null : null
  if (body.category !== undefined) payload.category = typeof body.category === 'string' ? body.category.trim().slice(0, 50) || null : null
  if (body.recur_type !== undefined && ['once', 'yearly', 'monthly'].includes(body.recur_type)) payload.recur_type = body.recur_type
  if (body.start_month !== undefined) {
    const m = Number(body.start_month)
    payload.start_month = Number.isInteger(m) && m >= 1 && m <= 12 ? m : null
  }
  if (body.start_day !== undefined) {
    const d = Number(body.start_day)
    payload.start_day = Number.isInteger(d) && d >= 1 && d <= 31 ? d : null
  }
  if (body.recur_month !== undefined) {
    const m = Number(body.recur_month)
    payload.recur_month = Number.isInteger(m) && m >= 1 && m <= 12 ? m : null
  }
  if (body.recur_day !== undefined) {
    const d = Number(body.recur_day)
    payload.recur_day = Number.isInteger(d) && d >= 1 && d <= 31 ? d : null
  }
  if (body.start_date !== undefined) {
    if (!body.start_date) payload.start_date = null
    else {
      const parsedDate = parseApiDate(body.start_date)
      if (parsedDate) payload.start_date = parsedDate
    }
  }
  if (body.due_date !== undefined) {
    if (!body.due_date) payload.due_date = null
    else {
      const parsedDate = parseApiDate(body.due_date)
      if (parsedDate) payload.due_date = parsedDate
    }
  }
  if (body.remind_days_before !== undefined) {
    const days = Number(body.remind_days_before)
    if (Number.isInteger(days) && days >= 0 && days <= 365) payload.remind_days_before = days
  }
  if (body.status !== undefined && ['pending', 'done', 'snoozed'].includes(body.status)) payload.status = body.status
  if (body.last_completed_cycle !== undefined) {
    payload.last_completed_cycle = typeof body.last_completed_cycle === 'string' ? body.last_completed_cycle.trim().slice(0, 20) || null : null
  }
  if (body.last_completed_at !== undefined) {
    if (!body.last_completed_at) payload.last_completed_at = null
    else {
      const parsedDate = new Date(body.last_completed_at)
      if (!Number.isNaN(parsedDate.getTime())) payload.last_completed_at = parsedDate
    }
  }
  if (body.action_url !== undefined) payload.action_url = typeof body.action_url === 'string' ? body.action_url.trim().slice(0, 500) || null : null
  if (body.action_label !== undefined) payload.action_label = typeof body.action_label === 'string' ? body.action_label.trim().slice(0, 100) || null : null
  if (body.sort_order !== undefined) {
    const order = Number(body.sort_order)
    if (Number.isInteger(order)) payload.sort_order = order
  }
  return payload
}

app.get('/api/reminders', requireAuth, async (_req, res) => {
  try {
    const rows = await query(`SELECT ${reminderColumns} FROM reminders ORDER BY sort_order ASC, created_at ASC`)
    res.json(rows)
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return res.json([])
    sendDatabaseError(res, error)
  }
})

app.post('/api/reminders', requireAuth, async (req, res) => {
  const reminder = reminderPayload(req.body || {})
  if (!reminder.title) return res.status(400).json({ message: '标题不能为空' })
  try {
    const columns = Object.keys(reminder)
    const result = await query(
      `INSERT INTO reminders (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((col) => reminder[col])
    )
    const rows = await query(`SELECT ${reminderColumns} FROM reminders WHERE id = ?`, [result.insertId])
    res.status(201).json(rows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.put('/api/reminders/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid reminder ID' })
  const reminder = reminderPayload(req.body || {})
  const columns = Object.keys(reminder)
  if (!columns.length) return res.status(400).json({ message: 'No valid fields provided' })
  try {
    const result = await query(
      `UPDATE reminders SET ${columns.map((col) => col + ' = ?').join(', ')} WHERE id = ?`,
      [...columns.map((col) => reminder[col]), id]
    )
    if (!result.affectedRows) return res.status(404).json({ message: 'Reminder not found' })
    const rows = await query(`SELECT ${reminderColumns} FROM reminders WHERE id = ?`, [id])
    res.json(rows[0])
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.delete('/api/reminders/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid reminder ID' })
  try {
    const result = await query('DELETE FROM reminders WHERE id = ?', [id])
    if (!result.affectedRows) return res.status(404).json({ message: 'Reminder not found' })
    res.status(204).end()
  } catch (error) {
    sendDatabaseError(res, error)
  }
})

app.post('/api/reminders/reorder', requireAuth, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : []
  if (!ids.length || ids.some((id) => !Number.isInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ message: 'Invalid order' })
  }
  let connection
  let transactionStarted = false
  try {
    connection = await pool.getConnection()
    await connection.beginTransaction()
    transactionStarted = true
    const caseSql = ids.map(() => 'WHEN id = ? THEN ?').join(' ')
    const caseParams = ids.flatMap((id, index) => [id, index])
    await connection.query(
      `UPDATE reminders SET sort_order = CASE ${caseSql} END WHERE id IN (${ids.map(() => '?').join(', ')})`,
      [...caseParams, ...ids]
    )
    await connection.commit()
    transactionStarted = false
    const reminders = await connection.query(`SELECT ${reminderColumns} FROM reminders ORDER BY sort_order ASC, created_at ASC`)
    res.json(reminders)
  } catch (error) {
    if (transactionStarted) await connection.rollback().catch(() => {})
    sendDatabaseError(res, error)
  } finally {
    connection?.release()
  }
})

app.use(express.static(clientDist))
app.get('/{*path}', spaFallbackLimiter, (_req, res, next) => {
  res.sendFile(clientIndexPath, (error) => {
    if (!error) return
    if (error.code === 'ENOENT') return res.status(404).send('Dashboard client is not built')
    next(error)
  })
})

const server = app.listen(port, async () => {
  if (!isDbConfigured) {
    console.warn(`[HomeLab API] 正在运行于 :${port}，但数据库未配置 (缺少: ${missingDbEnv.join(', ')})。请在 .env 中设置数据库连接。`)
    return
  }
  try {
    await query('SELECT 1 AS connected')
    console.log(`HomeLab API listening on :${port}; MariaDB connected`)
    await runMigrations().catch((err) => console.error('[Migrate] 自动迁移异常:', err.message))
    await getSessionSecret().catch((err) => console.error('Failed to initialize session secret:', err.message))
    setTimeout(() => { void runScheduledNotifications() }, 5000)
  } catch (error) {
    console.error(`HomeLab API listening on :${port}; MariaDB connection failed`, error.message)
  }
})

async function shutdown() {
  clearInterval(versionCheckTimer)
  clearInterval(domainCheckTimer)
  clearInterval(notificationTimer)
  if (pool) await pool.end().catch(() => {})
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
