import { isDbConfigured, query } from './db.js'
import { sendTelegramMessage } from './telegram.js'
import {
  formatPeriodText,
  getNotificationReminderState as getReminderState
} from '../shared/reminderCycle.js'

function escapeHtml(text) {
  if (!text) return ''
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeHttpUrl(rawUrl) {
  if (!rawUrl) return ''
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {
    return ''
  }
  return ''
}

/**
 * Record a notification entry to `notification_logs` table
 */
export async function recordNotificationLog({
  channel = 'telegram',
  category,
  targetType = null,
  targetId = null,
  title,
  content,
  status = 'success',
  errorMessage = null
}) {
  if (!isDbConfigured) return null
  try {
    const result = await query(
      `INSERT INTO notification_logs
       (channel, category, target_type, target_id, title, content, status, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        channel,
        category,
        targetType,
        targetId,
        String(title || '').slice(0, 200),
        String(content || ''),
        status,
        errorMessage ? String(errorMessage).slice(0, 1000) : null
      ]
    )
    return result.insertId
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') {
      console.error('[NotificationLog] 记录日志失败:', error.message)
    }
    return null
  }
}

/**
 * Check if a successful notification has been sent for this target in the last N hours
 * @param {string} targetType Target entity type ('reminder', 'domain', 'service')
 * @param {number} targetId Target entity primary key
 * @param {number} hours Minimum hours between notifications
 * @returns {Promise<boolean>}
 */
export async function hasNotifiedRecently(targetType, targetId, hours = 24) {
  if (!isDbConfigured) return false
  const intervalHours = Math.max(1, Math.round(hours))
  try {
    const rows = await query(
      `SELECT id, sent_at FROM notification_logs
       WHERE target_type = ? AND target_id = ? AND status = 'success'
         AND sent_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
       ORDER BY sent_at DESC LIMIT 1`,
      [targetType, targetId, intervalHours]
    )
    return rows.length > 0
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') {
      console.warn('[Notification] 检查历史通知失败:', error.message)
    }
    return false
  }
}

/**
 * Resolve effective Telegram credentials and configuration
 */
export function getTelegramConfig(settings = {}) {
  const tg = settings.telegram || {}
  const botToken = (tg.botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim()
  const chatId = (tg.chatId || process.env.TELEGRAM_CHAT_ID || '').toString().trim()
  const apiBase = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').trim()
  const enabled = Boolean(tg.enabled) && Boolean(botToken && chatId)
  const notifyReminders = tg.notifyReminders !== false
  const notifyDomains = tg.notifyDomains !== false
  const notifyServices = Boolean(tg.notifyServices)
  const remindIntervalDays = Math.max(1, Number(tg.remindIntervalDays) || 1)

  return {
    enabled,
    botToken,
    chatId,
    apiBase,
    notifyReminders,
    notifyDomains,
    notifyServices,
    remindIntervalDays
  }
}

/**
 * Check and send reminders via Telegram
 */
export async function checkAndSendReminders(settings) {
  const config = getTelegramConfig(settings)
  if (!config.enabled || !config.notifyReminders) return { sentCount: 0, skippedCount: 0 }

  if (!isDbConfigured) return { sentCount: 0, skippedCount: 0 }

  let reminders
  try {
    reminders = await query("SELECT * FROM reminders ORDER BY sort_order ASC, created_at ASC")
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') console.error('[Notification] 查询提醒事项失败:', error.message)
    return { sentCount: 0, skippedCount: 0 }
  }

  let sentCount = 0
  let skippedCount = 0

  for (const r of reminders) {
    const state = getReminderState(r)
    if (!state || !state.isDue) {
      skippedCount++
      continue
    }

    // Dynamic Interval / Frequency Rule:
    // If critical/urgent (<= 3 days or overdue), notify every 24 hours.
    // Otherwise, respect user's configured remindIntervalDays (e.g. every 1, 2, 3, 7 days).
    const intervalHours = state.isUrgent ? 24 : config.remindIntervalDays * 24

    const alreadyNotified = await hasNotifiedRecently('reminder', r.id, intervalHours)
    if (alreadyNotified) {
      skippedCount++
      continue
    }

    const title = `【待办提醒】${r.title}`
    const periodText = formatPeriodText(r)

    let content = `⏰ <b>【待办提醒】${escapeHtml(r.title)}</b>\n\n`
    content += `<b>当前状态:</b> ${escapeHtml(state.label)}\n`
    content += `<b>所属分类:</b> ${escapeHtml(r.category || '默认')}\n`
    content += `<b>提醒周期:</b> ${escapeHtml(periodText)}\n`
    if (r.description) {
      content += `<b>事项说明:</b> ${escapeHtml(r.description)}\n`
    }
    const actionUrl = safeHttpUrl(r.action_url)
    if (actionUrl) {
      content += `\n🔗 <a href="${escapeHtml(actionUrl)}">${escapeHtml(r.action_label || '立即前往处理')}</a>`
    }

    try {
      await sendTelegramMessage({
        botToken: config.botToken,
        chatId: config.chatId,
        text: content
      })
      await recordNotificationLog({
        channel: 'telegram',
        category: 'reminder',
        targetType: 'reminder',
        targetId: r.id,
        title,
        content,
        status: 'success'
      })
      sentCount++
    } catch (err) {
      console.error(`[Notification] 发送待办提醒 #${r.id} (${r.title}) 失败:`, err.message)
      await recordNotificationLog({
        channel: 'telegram',
        category: 'reminder',
        targetType: 'reminder',
        targetId: r.id,
        title,
        content,
        status: 'failed',
        errorMessage: err.message
      })
    }
  }

  return { sentCount, skippedCount }
}

/**
 * Check and send domain expiration alerts via Telegram
 */
export async function checkAndSendDomainAlerts(settings) {
  const config = getTelegramConfig(settings)
  if (!config.enabled || !config.notifyDomains) return { sentCount: 0, skippedCount: 0 }

  if (!isDbConfigured) return { sentCount: 0, skippedCount: 0 }

  let domains
  try {
    domains = await query('SELECT * FROM domains WHERE expiration_date IS NOT NULL ORDER BY expiration_date ASC')
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') console.error('[Notification] 查询域名信息失败:', error.message)
    return { sentCount: 0, skippedCount: 0 }
  }

  let sentCount = 0
  let skippedCount = 0
  const now = Date.now()
  const msPerDay = 86400000

  for (const d of domains) {
    const expireTime = new Date(d.expiration_date).getTime()
    const days = Math.ceil((expireTime - now) / msPerDay)

    // Alert if expiring in <= 30 days or already expired
    if (days > 30) {
      skippedCount++
      continue
    }

    // Urgency rule:
    // If <= 7 days, notify every 24 hours.
    // Otherwise notify every remindIntervalDays (e.g. 1, 3, 7 days).
    const intervalHours = days <= 7 ? 24 : config.remindIntervalDays * 24
    const alreadyNotified = await hasNotifiedRecently('domain', d.id, intervalHours)
    if (alreadyNotified) {
      skippedCount++
      continue
    }

    const title = `【域名到期】${d.domain_name}`
    const expDateStr = new Date(d.expiration_date).toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    })

    const statusLabel = days < 0 ? `已过期 ${Math.abs(days)} 天！` : (days === 0 ? '今日到期！' : `还剩 ${days} 天到期`)

    let content = `🌐 <b>【域名到期提醒】${escapeHtml(d.domain_name)}</b>\n\n`
    content += `<b>到期状态:</b> ${escapeHtml(statusLabel)}\n`
    content += `<b>到期日期:</b> ${escapeHtml(expDateStr)}\n`
    content += `<b>所属分类:</b> ${escapeHtml(d.category || '默认')}\n`
    if (d.registrar_name) {
      content += `<b>注册厂商:</b> ${escapeHtml(d.registrar_name)}\n`
    }
    const registrarUrl = safeHttpUrl(d.registrar_url)
    if (registrarUrl) {
      content += `\n🔗 <a href="${escapeHtml(registrarUrl)}">前往域名注册商续费</a>`
    }

    try {
      await sendTelegramMessage({
        botToken: config.botToken,
        chatId: config.chatId,
        text: content
      })
      await recordNotificationLog({
        channel: 'telegram',
        category: 'domain',
        targetType: 'domain',
        targetId: d.id,
        title,
        content,
        status: 'success'
      })
      sentCount++
    } catch (err) {
      console.error(`[Notification] 发送域名提醒 #${d.id} (${d.domain_name}) 失败:`, err.message)
      await recordNotificationLog({
        channel: 'telegram',
        category: 'domain',
        targetType: 'domain',
        targetId: d.id,
        title,
        content,
        status: 'failed',
        errorMessage: err.message
      })
    }
  }

  return { sentCount, skippedCount }
}

/**
 * Check and send service status alerts via Telegram
 */
export async function checkAndSendServiceAlerts(settings) {
  const config = getTelegramConfig(settings)
  if (!config.enabled || !config.notifyServices) return { sentCount: 0, skippedCount: 0 }

  if (!isDbConfigured) return { sentCount: 0, skippedCount: 0 }

  let services
  try {
    services = await query('SELECT * FROM services WHERE status IN (0, 2, 3) OR (docker_enabled = 1 AND docker_status IN (2, 3, 4))')
  } catch (error) {
    return { sentCount: 0, skippedCount: 0 }
  }

  let sentCount = 0
  let skippedCount = 0

  const dockerStatusNames = { 0: '未知', 1: '运行中', 2: '已停止', 3: '已退出', 4: '不健康' }

  for (const s of services) {
    // Notify at most once every 24 hours per unhealthy service
    const alreadyNotified = await hasNotifiedRecently('service', s.id, 24)
    if (alreadyNotified) {
      skippedCount++
      continue
    }

    const statusNames = { 0: '离线 (Offline)', 1: '运行中 (Running)', 2: '警告 (Warning)', 3: '错误 (Error)' }
    const statusText = statusNames[s.status] || '异常'

    const title = `【服务异常】${s.name}`
    let content = `🚨 <b>【服务异常提醒】${escapeHtml(s.name)}</b>\n\n`
    content += `<b>服务状态:</b> ${escapeHtml(statusText)}\n`
    content += `<b>所属分类:</b> ${escapeHtml(s.category || '默认')}\n`
    if (s.docker_enabled) {
      const dockerStateText = dockerStatusNames[s.docker_status] || '异常'
      const healthDetail = s.docker_health ? ` (${s.docker_health})` : ''
      const restartDetail = s.docker_restart_count > 0 ? ` · 重启 ${s.docker_restart_count} 次` : ''
      const containerLabel = s.docker_name ? `${s.docker_name} - ` : ''
      content += `<b>Docker 状态:</b> ${escapeHtml(`${containerLabel}${dockerStateText}${healthDetail}${restartDetail}`)}\n`
    }
    const url = safeHttpUrl(s.wan_url) || safeHttpUrl(s.lan_url)
    if (url) {
      content += `\n🔗 <a href="${escapeHtml(url)}">访问服务</a>`
    }

    try {
      await sendTelegramMessage({
        botToken: config.botToken,
        chatId: config.chatId,
        text: content
      })
      await recordNotificationLog({
        channel: 'telegram',
        category: 'service',
        targetType: 'service',
        targetId: s.id,
        title,
        content,
        status: 'success'
      })
      sentCount++
    } catch (err) {
      console.error(`[Notification] 发送服务告警 #${s.id} (${s.name}) 失败:`, err.message)
      await recordNotificationLog({
        channel: 'telegram',
        category: 'service',
        targetType: 'service',
        targetId: s.id,
        title,
        content,
        status: 'failed',
        errorMessage: err.message
      })
    }
  }

  return { sentCount, skippedCount }
}

/**
 * Dispatch all notification tasks (reminders, domains, services)
 */
export async function checkAndSendAllNotifications(settings) {
  const [reminders, domains, services] = await Promise.all([
    checkAndSendReminders(settings),
    checkAndSendDomainAlerts(settings),
    checkAndSendServiceAlerts(settings)
  ])
  return { reminders, domains, services }
}

/**
 * Send test message to verify Telegram bot setup
 */
export async function sendTestMessage({ botToken, chatId } = {}) {
  const token = (botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim()
  const chat = (chatId || process.env.TELEGRAM_CHAT_ID || '').toString().trim()

  if (!token) throw new Error('请输入 Telegram Bot Token')
  if (!chat) throw new Error('请输入 Telegram Chat ID')

  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false })
  const title = '【测试通知】HomeLab 控制中心'
  const content = `🔔 <b>【HomeLab 控制中心】Telegram 通知测试</b>\n\n` +
    `恭喜！您已成功接入 Telegram Bot 通知服务。\n` +
    `<b>测试时间:</b> ${escapeHtml(nowStr)}\n` +
    `<b>状态:</b> 正常联通`

  try {
    await sendTelegramMessage({
      botToken: token,
      chatId: chat,
      text: content
    })

    await recordNotificationLog({
      channel: 'telegram',
      category: 'test',
      targetType: null,
      targetId: null,
      title,
      content,
      status: 'success'
    })

    return { ok: true, message: '测试消息已成功发送至 Telegram！' }
  } catch (error) {
    await recordNotificationLog({
      channel: 'telegram',
      category: 'test',
      targetType: null,
      targetId: null,
      title,
      content,
      status: 'failed',
      errorMessage: error.message
    })
    throw error
  }
}

/**
 * Fetch recent notification logs
 */
export async function getNotificationLogs(limit = 20) {
  if (!isDbConfigured) return []
  const maxLimit = Math.min(100, Math.max(1, Number(limit) || 20))
  try {
    const rows = await query(
      `SELECT id, channel, category, target_type, target_id, title, content, status, error_message, sent_at
       FROM notification_logs
       ORDER BY sent_at DESC, id DESC
       LIMIT ?`,
      [maxLimit]
    )
    return rows
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return []
    throw error
  }
}
