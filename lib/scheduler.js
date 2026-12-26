export function nextRunAt(nowMs, intervalMinutes) {
  return nowMs + intervalMinutes * 60_000
}

export function advanceOverdue(nextRunAtMs, nowMs, intervalMinutes) {
  const interval = intervalMinutes * 60_000
  if (!Number.isFinite(nextRunAtMs)) return nowMs + interval
  if (nextRunAtMs > nowMs) return nextRunAtMs
  const steps = Math.floor((nowMs - nextRunAtMs) / interval) + 1
  return nextRunAtMs + steps * interval
}

export function dueSchedules(schedules, nowMs, paused) {
  if (paused || !Array.isArray(schedules)) return []
  return schedules.filter(schedule =>
    schedule?.enabled === true
    && Number.isFinite(schedule.nextRunAt)
    && schedule.nextRunAt <= nowMs)
}
