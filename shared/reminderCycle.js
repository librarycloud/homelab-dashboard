const MS_PER_DAY = 86400000

/**
 * Parse a date string or Date object into a local-midnight (or local-end-of-day) Date,
 * avoiding UTC-midnight day-shift on YYYY-MM-DD strings.
 */
export function parseLocalDate(value, endOfDay = false) {
  if (!value) return null
  let year
  let monthIndex
  let day

  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
    if (match) {
      year = Number(match[1])
      monthIndex = Number(match[2]) - 1
      day = Number(match[3])
    } else {
      const parsed = new Date(trimmed)
      if (Number.isNaN(parsed.getTime())) return null
      year = parsed.getFullYear()
      monthIndex = parsed.getMonth()
      day = parsed.getDate()
    }
  } else {
    const parsed = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(parsed.getTime())) return null
    year = parsed.getFullYear()
    monthIndex = parsed.getMonth()
    day = parsed.getDate()
  }

  return endOfDay
    ? new Date(year, monthIndex, day, 23, 59, 59, 999)
    : new Date(year, monthIndex, day, 0, 0, 0, 0)
}

/**
 * Format a Date or date string as YYYY-MM-DD in local time for <input type="date">.
 */
export function formatLocalDateInput(value) {
  const date = parseLocalDate(value, false)
  if (!date) return null
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Construct a Date clamped to the actual number of days in (year, monthIndex).
 * Prevents e.g. Feb 31 overflowing into March 3.
 */
export function makeClampedDate(year, monthIndex, day, endOfDay = false) {
  const norm = new Date(year, monthIndex, 1)
  const y = norm.getFullYear()
  const m = norm.getMonth()
  const maxDay = new Date(y, m + 1, 0).getDate()
  const clampedDay = Math.max(1, Math.min(Number(day) || 1, maxDay))
  return endOfDay
    ? new Date(y, m, clampedDay, 23, 59, 59, 999)
    : new Date(y, m, clampedDay, 0, 0, 0, 0)
}

/**
 * Whole calendar days between fromDate and toDate (immune to time-of-day & DST).
 * Returns 0 when both fall on the same calendar date.
 */
export function calendarDaysDiff(fromDate, toDate) {
  const fromMid = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate()).getTime()
  const toMid = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate()).getTime()
  return Math.round((toMid - fromMid) / MS_PER_DAY)
}

export function hasReminderPeriod(r) {
  if (!r) return false
  if (r.recur_type === 'yearly') return Boolean(r.start_month && r.start_day)
  if (r.recur_type === 'monthly') return Boolean(r.start_day)
  if (r.recur_type === 'once') return Boolean(r.start_date)
  return false
}

/**
 * Compute target cycle dates and completion state for a reminder.
 */
export function getCycleInfo(r, nowDate = new Date()) {
  if (!r) return null
  const nowMs = nowDate.getTime()
  const currentYear = nowDate.getFullYear()
  const currentMonth = nowDate.getMonth() // 0-based

  // 1. One-off ('once')
  if (r.recur_type === 'once') {
    const start = parseLocalDate(r.start_date, false)
    const end = parseLocalDate(r.due_date, true)
    const isDone = r.status === 'done' || r.last_completed_cycle === 'once'
    const overdueDays = !isDone && end && nowMs > end.getTime()
      ? Math.max(1, calendarDaysDiff(end, nowDate))
      : 0
    const isOverdue = overdueDays > 0
    return {
      cycleKey: 'once',
      cycleLabel: '',
      start,
      end,
      isPeriod: Boolean(start),
      isDone,
      isOverdue,
      overdueDays,
      lastDoneCycle: isDone ? 'once' : null
    }
  }

  // 2. Yearly ('yearly')
  if (r.recur_type === 'yearly' && r.recur_month && r.recur_day) {
    const hasStart = Boolean(r.start_month && r.start_day)
    const isCrossYear = hasStart && (
      r.start_month > r.recur_month ||
      (r.start_month === r.recur_month && r.start_day > r.recur_day)
    )

    let lastCompletedYear = null
    if (r.last_completed_cycle && /^\d{4}$/.test(String(r.last_completed_cycle).trim())) {
      lastCompletedYear = Number(String(r.last_completed_cycle).trim())
    } else if (r.status === 'done') {
      lastCompletedYear = currentYear
    }

    let targetYear = currentYear
    if (lastCompletedYear !== null && lastCompletedYear >= currentYear) {
      targetYear = lastCompletedYear + 1
    }

    const end = makeClampedDate(targetYear, r.recur_month - 1, r.recur_day, true)
    const endStartOfDay = makeClampedDate(targetYear, r.recur_month - 1, r.recur_day, false)
    let start = null
    if (hasStart) {
      const startYear = isCrossYear ? targetYear - 1 : targetYear
      start = makeClampedDate(startYear, r.start_month - 1, r.start_day, false)
    }

    const remindDays = r.remind_days_before ?? 30
    const anchor = start || endStartOfDay
    const windowOpen = new Date(anchor.getTime() - remindDays * MS_PER_DAY)

    let isDone = false
    let isOverdue = false
    let isActive = false
    const daysToWindowOpen = calendarDaysDiff(nowDate, windowOpen)
    const daysToEnd = calendarDaysDiff(nowDate, end)

    if (lastCompletedYear !== null && lastCompletedYear >= currentYear) {
      if (nowMs < windowOpen.getTime()) {
        isDone = true
      } else if (nowMs > end.getTime()) {
        isOverdue = true
        isActive = true
      } else {
        isActive = true
      }
    } else if (nowMs > end.getTime()) {
      isOverdue = true
      isActive = true
    } else if (nowMs >= windowOpen.getTime()) {
      isActive = true
    }

    const overdueDays = isOverdue ? Math.max(1, calendarDaysDiff(end, nowDate)) : 0

    return {
      cycleKey: String(targetYear),
      cycleLabel: `${targetYear}年`,
      targetYear,
      lastCompletedYear,
      start,
      end,
      windowOpen,
      daysToWindowOpen,
      daysToEnd,
      isPeriod: hasStart,
      isDone,
      isOverdue,
      isActive,
      overdueDays,
      lastDoneCycle: lastCompletedYear ? `${lastCompletedYear}年` : null
    }
  }

  // 3. Monthly ('monthly')
  if (r.recur_type === 'monthly' && r.recur_day) {
    const hasStart = Boolean(r.start_day)
    const isCrossMonth = hasStart && r.start_day > r.recur_day
    const fmtMonthCycle = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`

    let lastCompletedIndex = null
    let lastCompletedLabel = null
    const rawCycle = r.last_completed_cycle ? String(r.last_completed_cycle).trim() : ''
    const monthMatch = /^(\d{4})-(\d{1,2})$/.exec(rawCycle)
    if (monthMatch) {
      const py = Number(monthMatch[1])
      const pm = Number(monthMatch[2]) - 1
      if (pm >= 0 && pm <= 11) {
        lastCompletedIndex = py * 12 + pm
        lastCompletedLabel = `${pm + 1}月`
      }
    } else if (r.status === 'done') {
      lastCompletedIndex = currentYear * 12 + currentMonth
      lastCompletedLabel = `${currentMonth + 1}月`
    }

    const currentIndex = currentYear * 12 + currentMonth
    let targetIndex = currentIndex
    if (lastCompletedIndex !== null && lastCompletedIndex >= currentIndex) {
      targetIndex = lastCompletedIndex + 1
    }

    const targetY = Math.floor(targetIndex / 12)
    const targetM = targetIndex % 12

    const end = makeClampedDate(targetY, targetM, r.recur_day, true)
    const endStartOfDay = makeClampedDate(targetY, targetM, r.recur_day, false)
    const start = hasStart
      ? makeClampedDate(targetY, isCrossMonth ? targetM - 1 : targetM, r.start_day, false)
      : null

    const remindDays = r.remind_days_before ?? 5
    const anchor = start || endStartOfDay
    const windowOpen = new Date(anchor.getTime() - remindDays * MS_PER_DAY)

    let isDone = false
    let isOverdue = false
    let isActive = false
    const daysToEnd = calendarDaysDiff(nowDate, end)
    const daysToWindowOpen = calendarDaysDiff(nowDate, windowOpen)

    if (lastCompletedIndex !== null && lastCompletedIndex >= currentIndex) {
      if (nowMs < windowOpen.getTime()) {
        isDone = true
      } else if (nowMs > end.getTime()) {
        isOverdue = true
        isActive = true
      } else {
        isActive = true
      }
    } else if (nowMs > end.getTime()) {
      isOverdue = true
      isActive = true
    } else if (nowMs >= windowOpen.getTime()) {
      isActive = true
    }

    const overdueDays = isOverdue ? Math.max(1, calendarDaysDiff(end, nowDate)) : 0

    return {
      cycleKey: fmtMonthCycle(targetY, targetM),
      cycleLabel: `${targetM + 1}月`,
      start,
      end,
      windowOpen,
      daysToWindowOpen,
      daysToEnd,
      isPeriod: hasStart,
      isDone,
      isOverdue,
      isActive,
      overdueDays,
      lastDoneCycle: lastCompletedLabel
    }
  }

  return null
}

/**
 * Full UI state for Reminders.vue cards & filters.
 */
export function getReminderState(r, nowDate = new Date()) {
  const isPeriod = hasReminderPeriod(r)
  if (r.status === 'snoozed') {
    return {
      level: 'ok',
      label: '已暂缓',
      badgeClass: 'level-ok',
      progress: 0,
      isActive: false,
      isDone: false,
      isSnoozed: true,
      isPeriodProgress: false,
      isPeriod
    }
  }

  const win = getCycleInfo(r, nowDate)
  if (!win || !win.end) {
    if (r.status === 'done') {
      return { level: 'done', label: '已完成', badgeClass: 'level-done', progress: 100, isActive: false, isDone: true, isPeriodProgress: false, isPeriod }
    }
    return { level: 'ok', label: '—', badgeClass: 'level-ok', progress: 0, isActive: false, isDone: false, isPeriodProgress: false, isPeriod }
  }

  const nowMs = nowDate.getTime()

  // 1. Completed / resting state
  if (win.isDone) {
    const daysWait = win.daysToWindowOpen ?? win.daysToEnd
    const prevPrefix = win.lastDoneCycle ? `${win.lastDoneCycle}已办结 · ` : '已完成 · '
    const label = daysWait > 0 ? `${prevPrefix}距下期 ${daysWait} 天` : (win.lastDoneCycle ? `${win.lastDoneCycle}已办结` : '已完成')
    return {
      level: 'done',
      label,
      badgeClass: 'level-done',
      progress: 100,
      isActive: false,
      isDone: true,
      isPeriodProgress: false,
      isPeriod,
      daysWait
    }
  }

  // 2. Overdue
  if (win.isOverdue) {
    const cyclePrefix = win.cycleLabel ? `${win.cycleLabel} ` : ''
    return {
      level: 'critical',
      label: `${cyclePrefix}已逾期！请尽快办理`,
      badgeClass: 'level-critical',
      progress: 100,
      isExpired: true,
      isActive: true,
      isDone: false,
      isOverdue: true,
      isPeriodProgress: false,
      isPeriod,
      overdueDays: win.overdueDays
    }
  }

  // 3. Period with start & end
  if (win.start) {
    const daysToStart = calendarDaysDiff(nowDate, win.start)
    const daysToEnd = calendarDaysDiff(nowDate, win.end)

    if (nowMs < win.start.getTime()) {
      const cyclePrefix = win.cycleLabel ? `${win.cycleLabel} ` : ''
      return {
        level: daysToStart <= 7 ? 'warning' : 'ok',
        label: daysToStart <= 1 ? `${cyclePrefix}明天开始办理` : `${cyclePrefix}还有 ${daysToStart} 天开始`,
        badgeClass: daysToStart <= 7 ? 'level-warning' : 'level-upcoming',
        daysToStart,
        daysToEnd,
        progress: 0,
        isUpcoming: true,
        isActive: false,
        isDone: false,
        isPeriodProgress: false,
        isPeriod
      }
    }

    if (nowMs >= win.start.getTime() && nowMs <= win.end.getTime()) {
      const totalDays = Math.max(1, calendarDaysDiff(win.start, win.end) + 1)
      const elapsedDays = Math.max(0, calendarDaysDiff(win.start, nowDate))
      const progress = Math.min(100, Math.max(5, Math.round(((elapsedDays + 1) / totalDays) * 100)))

      if (daysToEnd <= 3) {
        return {
          level: 'critical',
          label: daysToEnd <= 0 ? '今日截止！' : `最后 ${daysToEnd} 天截止！`,
          badgeClass: 'level-critical',
          daysToEnd,
          totalDays,
          elapsedDays,
          progress,
          isActive: true,
          isDone: false,
          isPeriodProgress: true,
          isPeriod
        }
      }
      return {
        level: daysToEnd <= 7 ? 'warning' : 'active',
        label: `办理期中 · 还剩 ${daysToEnd} 天`,
        badgeClass: daysToEnd <= 7 ? 'level-warning' : 'level-active',
        daysToEnd,
        totalDays,
        elapsedDays,
        progress,
        isActive: true,
        isDone: false,
        isPeriodProgress: true,
        isPeriod
      }
    }
  }

  // 4. Single point in time deadline
  const days = calendarDaysDiff(nowDate, win.end)
  const remindBefore = r.remind_days_before ?? 30
  if (days <= 0) return { level: 'critical', label: '今天截止！', badgeClass: 'level-critical', days, isActive: true, isDone: false, isPeriodProgress: false, isPeriod }
  if (days <= 3) return { level: 'critical', label: `仅剩 ${days} 天`, badgeClass: 'level-critical', days, isActive: true, isDone: false, isPeriodProgress: false, isPeriod }
  if (days <= remindBefore) return { level: 'warning', label: `还有 ${days} 天`, badgeClass: 'level-warning', days, isActive: true, isDone: false, isPeriodProgress: false, isPeriod }
  return { level: 'ok', label: `还有 ${days} 天`, badgeClass: 'level-ok', days, isActive: false, isDone: false, isPeriodProgress: false, isPeriod }
}

/**
 * Notification state for Telegram alerts (mirrors UI state).
 */
export function getNotificationReminderState(r, nowDate = new Date()) {
  if (r.status === 'snoozed') return null
  const win = getCycleInfo(r, nowDate)
  if (!win || !win.end || win.isDone) return null

  if (win.isOverdue) {
    const cyclePrefix = win.cycleLabel ? `${win.cycleLabel} ` : ''
    return {
      isDue: true,
      isUrgent: true,
      label: `${cyclePrefix}已逾期！请尽快办理`
    }
  }

  const nowMs = nowDate.getTime()

  if (win.start) {
    const daysToStart = calendarDaysDiff(nowDate, win.start)
    const daysToEnd = calendarDaysDiff(nowDate, win.end)

    if (nowMs < win.start.getTime()) {
      return {
        isDue: false,
        daysToStart,
        daysToEnd,
        label: daysToStart <= 1 ? '明天开始办理' : `还有 ${daysToStart} 天开始`
      }
    }

    return {
      isDue: true,
      isUrgent: daysToEnd <= 3,
      daysToEnd,
      label: daysToEnd <= 0 ? '今日截止！' : (daysToEnd <= 3 ? `最后 ${daysToEnd} 天截止！` : `办理期中 · 还剩 ${daysToEnd} 天`)
    }
  }

  const days = calendarDaysDiff(nowDate, win.end)
  const remindBefore = r.remind_days_before ?? 30
  if (days <= 0) return { isDue: true, isUrgent: true, days, label: '今天截止！' }
  if (days <= 3) return { isDue: true, isUrgent: true, days, label: `仅剩 ${days} 天！` }
  if (days <= remindBefore) return { isDue: true, isUrgent: false, days, label: `还有 ${days} 天` }

  return { isDue: false, days, label: `还有 ${days} 天` }
}

export function formatPeriodText(r) {
  if (r.recur_type === 'yearly') {
    if (r.start_month && r.start_day) {
      return `每年 ${r.start_month} 月 ${r.start_day} 日 ～ ${r.recur_month} 月 ${r.recur_day} 日`
    }
    return r.recur_month && r.recur_day ? `每年 ${r.recur_month} 月 ${r.recur_day} 日 截止` : '—'
  }
  if (r.recur_type === 'monthly') {
    if (r.start_day) {
      return `每月 ${r.start_day} 日 ～ ${r.recur_day} 日`
    }
    return r.recur_day ? `每月 ${r.recur_day} 日 截止` : '—'
  }
  if (r.recur_type === 'once') {
    const fmt = (d) => {
      const local = parseLocalDate(d, false)
      return local ? local.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' }) : ''
    }
    if (r.start_date && r.due_date) {
      return `${fmt(r.start_date)} ～ ${fmt(r.due_date)}`
    }
    if (r.due_date) return `${fmt(r.due_date)} 截止`
  }
  return '—'
}
