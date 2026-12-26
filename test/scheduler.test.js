import test from 'node:test'
import assert from 'node:assert/strict'
import { advanceOverdue, dueSchedules, nextRunAt } from '../lib/scheduler.js'

test('nextRunAt adds the interval in minutes', () => {
  assert.equal(nextRunAt(1_000, 5), 301_000)
  assert.equal(nextRunAt(0, 60), 3_600_000)
})

test('advanceOverdue keeps a future slot and moves a due slot to the next future one', () => {
  assert.equal(advanceOverdue(500_000, 1_000, 5), 500_000)
  assert.equal(advanceOverdue(300_000, 300_000, 5), 600_000)
  assert.equal(advanceOverdue(0, 301_000, 5), 600_000)
  assert.equal(advanceOverdue(undefined, 1_000, 5), 301_000)
})

test('dueSchedules filters disabled, paused, and not-yet-due entries', () => {
  const schedules = [
    { id: 'a', enabled: true, nextRunAt: 100 },
    { id: 'b', enabled: false, nextRunAt: 100 },
    { id: 'c', enabled: true, nextRunAt: 200 },
    { id: 'd', enabled: true, nextRunAt: 100 },
  ]
  assert.deepEqual(dueSchedules(schedules, 150, false).map(item => item.id), ['a', 'd'])
  assert.deepEqual(dueSchedules(schedules, 150, true), [])
  assert.deepEqual(dueSchedules(undefined, 150, false), [])
})
