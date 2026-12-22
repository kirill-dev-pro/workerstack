import { expect, test } from 'bun:test'

import type { RateLimitStore } from './platform'

import { hostRateLimitStorage, withRateLimitDefaults } from './auth-rate-limit'
import { createMemoryRateLimitStore } from './platform'

function recordingStore(): RateLimitStore & { keys: string[] } {
  const memory = createMemoryRateLimitStore()
  const keys: string[] = []
  return {
    keys,
    hit(key, windowMs, max, now) {
      keys.push(key)
      return memory.hit(key, windowMs, max, now)
    },
  }
}

test('sign-in attempts are counted in the host store, and the fourth is refused', async () => {
  const store = recordingStore()
  const { consume } = hostRateLimitStorage(store)
  const rule = { window: 10, max: 3 }
  const key = '203.0.113.7|/sign-in/email'
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(await consume(key, rule)).toEqual({
      allowed: true,
      retryAfter: null,
    })
  }
  const refused = await consume(key, rule)
  expect(refused.allowed).toBe(false)
  expect(refused.retryAfter).toBeGreaterThanOrEqual(1)
  expect(refused.retryAfter).toBeLessThanOrEqual(10)
  expect(store.keys).toEqual(Array(4).fill(`auth:${key}`))
})

test('a second isolate with the same host store continues the count', async () => {
  const store = recordingStore()
  const first = hostRateLimitStorage(store)
  const second = hostRateLimitStorage(store)
  const rule = { window: 10, max: 3 }
  const key = '203.0.113.7|/sign-in/email'
  await first.consume(key, rule)
  await second.consume(key, rule)
  await first.consume(key, rule)
  expect((await second.consume(key, rule)).allowed).toBe(false)
})

test('session reads never reach the host store', async () => {
  const store = recordingStore()
  const { consume } = hostRateLimitStorage(store)
  const rule = { window: 10, max: 2 }
  const key = '2001:0db8:0000:0000:0000:0000:0000:0000|/get-session'
  expect((await consume(key, rule)).allowed).toBe(true)
  expect((await consume(key, rule)).allowed).toBe(true)
  expect((await consume(key, rule)).allowed).toBe(false)
  expect(store.keys).toEqual([])
})

test('an unreachable host store counts in the isolate instead of failing the sign-in', async () => {
  const { consume } = hostRateLimitStorage({
    hit: async () => {
      throw new Error('Durable Object unavailable')
    },
  })
  const rule = { window: 10, max: 1 }
  expect((await consume('203.0.113.7|/sign-in/email', rule)).allowed).toBe(true)
  expect((await consume('203.0.113.7|/sign-in/email', rule)).allowed).toBe(
    false,
  )
})

test('defaults fill gaps and leave the app’s own choices alone', () => {
  const store = createMemoryRateLimitStore()
  const filled = withRateLimitDefaults({ rateLimit: { max: 50 } }, store)
  expect(filled.rateLimit?.max).toBe(50)
  expect(typeof filled.rateLimit?.customStorage?.consume).toBe('function')
  expect(filled.advanced?.ipAddress?.ipAddressHeaders).toEqual([
    'cf-connecting-ip',
    'x-forwarded-for',
  ])

  // No host store: better-auth's own counter stays, the headers still apply.
  const local = withRateLimitDefaults({}, undefined)
  expect(local.rateLimit).toBeUndefined()
  expect(local.advanced?.ipAddress?.ipAddressHeaders).toEqual([
    'cf-connecting-ip',
    'x-forwarded-for',
  ])

  const own = { consume: async () => ({ allowed: true, retryAfter: null }) }
  expect(
    withRateLimitDefaults({ rateLimit: { customStorage: own } }, store)
      .rateLimit?.customStorage,
  ).toBe(own)
  expect(
    withRateLimitDefaults({ rateLimit: { storage: 'database' } }, store)
      .rateLimit?.customStorage,
  ).toBeUndefined()
  const kept = withRateLimitDefaults(
    {
      advanced: {
        useSecureCookies: true,
        ipAddress: { ipAddressHeaders: ['x-real-ip'], ipv6Subnet: 56 },
      },
    },
    store,
  )
  expect(kept.advanced).toEqual({
    useSecureCookies: true,
    ipAddress: { ipAddressHeaders: ['x-real-ip'], ipv6Subnet: 56 },
  })
})

test('production turns the limits on, whatever better-auth sees in process.env', () => {
  const store = createMemoryRateLimitStore()
  expect(withRateLimitDefaults({}, store, true).rateLimit?.enabled).toBe(true)
  expect(withRateLimitDefaults({}, undefined, true).rateLimit).toEqual({
    enabled: true,
  })
  expect(
    withRateLimitDefaults({ rateLimit: { enabled: false } }, store, true)
      .rateLimit?.enabled,
  ).toBe(false)
  // Elsewhere the choice stays better-auth's.
  expect(
    withRateLimitDefaults({}, store, false).rateLimit?.enabled,
  ).toBeUndefined()
})
