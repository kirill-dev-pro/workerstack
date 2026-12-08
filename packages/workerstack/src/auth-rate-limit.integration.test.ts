import { expect, test } from 'bun:test'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { RateLimitStore } from './platform'

import { libsql } from './database/libsql'
import { workerstack } from './index'
import { createMemoryRateLimitStore } from './platform'
import { provision } from './provision-schema'

const timestamps = {
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
}
const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  ...timestamps,
})
const session = sqliteTable('session', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  token: text('token').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  ...timestamps,
})
const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', {
    mode: 'timestamp',
  }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', {
    mode: 'timestamp',
  }),
  scope: text('scope'),
  password: text('password'),
  ...timestamps,
})
const verification = sqliteTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' }),
})

const signIn = (address: string) =>
  new Request('http://localhost/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
      'cf-connecting-ip': address,
      // What a client behind a forwarding proxy looks like on Cloudflare:
      // two addresses, which better-auth alone would not accept as one.
      'x-forwarded-for': `198.51.100.1, ${address}`,
    },
    body: JSON.stringify({
      email: 'nobody@example.com',
      password: 'wrong-password-1',
    }),
  })

test('wrong passwords sent to two isolates meet one limit, per address', async () => {
  const memory = createMemoryRateLimitStore()
  const hits: string[] = []
  const store: RateLimitStore = {
    hit(key, windowMs, max, now) {
      hits.push(key)
      return memory.hit(key, windowMs, max, now)
    },
  }
  const backend = workerstack({
    schema: { user, session, account, verification },
    database: { url: ':memory:', adapter: libsql() },
    // better-auth turns its limiter on by itself only in production.
    auth: { emailAndPassword: { enabled: true }, rateLimit: { enabled: true } },
  })
  const isolate = async () => {
    const app = await backend.start({
      env: {},
      deferAuth: true,
      platform: { rateLimit: store },
    })
    await provision(app as never, { force: true })
    return app
  }
  const isolates = [await isolate(), await isolate()]
  try {
    const statuses: number[] = []
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await isolates[attempt % 2]!.handler(
        signIn('203.0.113.7'),
      )
      statuses.push(response.status)
    }
    expect(statuses).toEqual([401, 401, 401, 429])
    expect(new Set(hits)).toEqual(new Set(['auth:203.0.113.7|/sign-in/email']))
    // Another address has its own count.
    expect((await isolates[0]!.handler(signIn('203.0.113.8'))).status).toBe(401)
  } finally {
    for (const app of isolates) await app.close()
  }
})
