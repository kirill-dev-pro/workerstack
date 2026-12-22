// src/auth-rate-limit.ts — better-auth's sign-in limits, counted where every
// isolate sees them. better-auth keeps its counters in the memory of the
// process that answered, and Cloudflare does not keep a client on one isolate:
// on a deployed app a client that opened a connection per attempt never met
// the limit of three sign-ins in ten seconds.
import type { BetterAuthConfig } from './config'

import { createMemoryRateLimitStore, type RateLimitStore } from './platform'

/**
 * Cloudflare sets `cf-connecting-ip` itself, whatever the client sent. A
 * client-supplied `x-forwarded-for` gets the real address appended, and
 * better-auth refuses a header with two addresses: such a caller (anyone
 * behind a forwarding proxy) would share one bucket with all the others.
 */
const IP_HEADERS = ['cf-connecting-ip', 'x-forwarded-for']

/** Read on every page load; a counter in the isolate is enough for it. */
const LOCAL_PATHS = new Set(['/get-session'])

type Consume = NonNullable<
  NonNullable<BetterAuthConfig['rateLimit']>['customStorage']
>['consume']

export function hostRateLimitStorage(store: RateLimitStore): {
  consume: Consume
} {
  const local = createMemoryRateLimitStore()
  return {
    async consume(key, rule) {
      // better-auth's key is `<address>|<path>`.
      const path = key.slice(key.indexOf('|') + 1)
      const now = Date.now()
      const hit = async (target: RateLimitStore) => {
        const { allowed, resetAt } = await target.hit(
          `auth:${key}`,
          rule.window * 1000,
          rule.max,
          now,
        )
        return {
          allowed,
          retryAfter: allowed
            ? null
            : Math.max(1, Math.ceil((resetAt - now) / 1000)),
        }
      }
      if (LOCAL_PATHS.has(path)) return hit(local)
      try {
        return await hit(store)
      } catch {
        // The host's counter is unreachable: count here rather than turn
        // every sign-in into an error.
        return hit(local)
      }
    },
  }
}

/**
 * Only fills gaps: an app that chose its own rate-limit storage, secondary
 * storage or address headers keeps them. Without a host store (tests, Bun
 * tooling) better-auth's own in-memory counter stays in place.
 *
 * better-auth limits only in production, and decides that from
 * `process.env.NODE_ENV` when its module loads. celld passes variables to the
 * handler and not to `process.env`, so there it limited nothing: `production`
 * is what the resolved environment says.
 */
export function withRateLimitDefaults(
  cfg: BetterAuthConfig,
  store: RateLimitStore | undefined,
  production = false,
): BetterAuthConfig {
  const ipAddress = cfg.advanced?.ipAddress
  const out: BetterAuthConfig = {
    ...cfg,
    advanced: {
      ...cfg.advanced,
      ipAddress: {
        ...ipAddress,
        ipAddressHeaders: ipAddress?.ipAddressHeaders ?? IP_HEADERS,
      },
    },
    ...(production && { rateLimit: { enabled: true, ...cfg.rateLimit } }),
  }
  if (
    !store ||
    cfg.rateLimit?.customStorage ||
    cfg.rateLimit?.storage ||
    cfg.secondaryStorage
  )
    return out
  return {
    ...out,
    rateLimit: { ...out.rateLimit, customStorage: hostRateLimitStorage(store) },
  }
}
