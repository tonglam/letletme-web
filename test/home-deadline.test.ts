import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	computeTimeLeft,
	homeDeadlineWaitMs,
	homeDeadlineRefreshDelayMs
} from '../lib/home-deadline'

describe('Home deadline initial state', () => {
	it('computes the server-rendered countdown from explicit timestamps', () => {
		const now = Date.UTC(2026, 7, 14, 0, 0, 0)
		assert.deepEqual(computeTimeLeft(now + 90_061_000, now), {
			days: 1,
			hours: 1,
			minutes: 1,
			seconds: 1
		})
	})

	it('returns zeros for absent or elapsed deadlines', () => {
		assert.deepEqual(computeTimeLeft(null, 100), {
			days: 0,
			hours: 0,
			minutes: 0,
			seconds: 0
		})
		assert.deepEqual(computeTimeLeft(99, 100), {
			days: 0,
			hours: 0,
			minutes: 0,
			seconds: 0
		})
	})

	it('keeps post-deadline retries alive with a bounded backoff', () => {
		assert.deepEqual(
			[1, 2, 3, 5, 9, 20].map(homeDeadlineRefreshDelayMs),
			[30_000, 30_000, 60_000, 120_000, 300_000, 300_000]
		)
	})
})

describe('Home deadline wake-up', () => {
	it('includes the 500ms buffer before bounding each timer', () => {
		const max = 2_147_483_647
		const now = Date.UTC(2026, 6, 1)
		for (const delta of [-1, 0, 1]) {
			const deadline = now + max - 500 + delta
			assert.equal(homeDeadlineWaitMs(deadline, now), Math.min(max + delta, max))
		}
	})

	it('recomputes the remainder after a long delay or a late wake-up', () => {
		const now = Date.UTC(2026, 6, 1)
		const day = 86_400_000
		for (const [days, steps] of [[3, 1], [24, 1], [25, 2], [30, 2], [60, 3]]) {
			const deadline = now + days * day
			let wake = now
			for (let step = 0; step < steps; step++) {
				const delay = homeDeadlineWaitMs(deadline, wake)
				assert.ok(delay > 0 && delay <= 2_147_483_647)
				wake += delay
			}
			assert.equal(wake, deadline + 500)
			assert.equal(homeDeadlineWaitMs(deadline, wake), 0)
			assert.equal(homeDeadlineWaitMs(deadline, wake + day), 0)
		}
	})
})
