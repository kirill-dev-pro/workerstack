# workerstack

A full-stack framework for Cloudflare Workers. One declaration describes the
database, auth, API, file buckets, jobs, cron, realtime, and rate limits; the
TanStack Start app renders on the server in the same Worker.

Workerstack started as the Workers rewrite of Bunderstack. Bunderstack 0.x
stays the choice for apps that need a long-running Bun process (a headless
browser, native database drivers, large files in memory).

```sh
bun add workerstack better-auth drizzle-orm valibot @libsql/client
bun add -d vite wrangler @cloudflare/vite-plugin drizzle-kit
```

## The backend

```ts
// src/workerstack.ts
import { workerstack } from 'workerstack'
import { defineAccess } from 'workerstack/access'
import { libsql } from 'workerstack/libsql'
import * as v from 'valibot'

import * as schema from './schema'

export const backend = workerstack({
  schema,
  database: { adapter: libsql() },
  access: defineAccess(schema, {
    notes: { crud: true, list: 'authenticated', create: 'authenticated' },
  }),
  auth: ({ env }) => ({
    baseURL: env.APP_URL,
    emailAndPassword: { enabled: true },
  }),
  storage: { buckets: { media: { upload: { maxSize: '5mb' } } } },
  realtime: true,
  rateLimit: { windowMs: 60_000, max: 100 },
  jobs: (j) =>
    j.define({
      noteCreated: j.job({
        input: v.object({ noteId: v.string() }),
        handler: async (input, ctx) => {
          /* ... */
        },
      }),
      nightly: j.cron({ schedule: '0 3 * * *', handler: async () => {} }),
    }),
  api: (o) => ({
    ping: o.public
      .route({ method: 'GET', path: '/api/ping' })
      .handler(() => ({ ok: true })),
  }),
})

export type App = Awaited<ReturnType<typeof backend.start>>
```

```ts
// vite.config.ts — SSR with TanStack Start by default.
import viteReact from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { workerstack } from 'workerstack/vite'

export default defineConfig({ plugins: [workerstack(), viteReact()] })
```

```ts
// src/api.ts — one client for loaders, server functions, and the browser.
import { workerstackStart } from 'workerstack/start'

import type { App } from './workerstack'

export const { createQueryClient, createApi } = workerstackStart<App>()
```

On the server the client calls the backend inside the same isolate and
forwards the request cookie; in the browser it calls `/api` over HTTP.

## Commands

```sh
bunx workerstack dev        # sqld + Vite on workerd, the production runtime
bunx workerstack build      # dist/server/index.js and dist/client
bunx workerstack blueprint  # writes workerstack.blueprint.yaml
bunx workerstack wrangler   # writes wrangler.json from the blueprint
```

`workerstack.blueprint.yaml` is the single source of truth for hosting: the
database, buckets, Durable Objects (Scheduler, RealtimeHub, RateLimiter), cron,
and the Worker entry. `wrangler.json` is generated from it. Commit the
blueprint and the Drizzle migrations; a host deploys from them.

## Runtime

- Database: SQLite through libsql. Locally `workerstack dev` starts sqld;
  hosted apps use Turso.
- Files: R2 bindings, one per declared bucket.
- Jobs and cron: a Scheduler Durable Object wakes on alarms; there is no
  worker process.
- Realtime: a RealtimeHub Durable Object fans writes out to subscribers.
- Rate limits: a RateLimiter Durable Object.

Code runs in a Worker isolate: no file system, no child processes, no native
modules, and CPU time per request is limited.

## Security defaults

Every response carries `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, a rule that only the app
itself may show it in a frame (`Content-Security-Policy: frame-ancestors
'self'` and `X-Frame-Options: SAMEORIGIN`) and, over HTTPS,
`Strict-Transport-Security: max-age=31536000`. The Worker adds them to its own
responses (pages and `/api`), keeping any header the app already set.
`workerstack build` writes the same headers to `dist/client/_headers` for the
static files a host serves without running the Worker, and gives Vite's
hashed files in `/assets/` a year of browser cache
(`Cache-Control: public, max-age=31536000, immutable`).

```ts
workerstack({
  // An app shown inside another site, such as a Telegram Mini App:
  securityHeaders: {
    frame: ['https://web.telegram.org'], // 'self' | 'none' | 'any' | origins
    hsts: { includeSubDomains: true }, // or false
    headers: {
      'Permissions-Policy': 'camera=(), microphone=()',
      // A full policy replaces the frame rule; keep frame-ancestors in it.
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'",
    },
  },
})
```

`securityHeaders: false` sends none. An app with its own `public/_headers`
keeps that file as it is, and files the app puts in `public/assets/` switch
the year-long cache off, since their names do not change with their content.

A file from a bucket that the app streams itself (a public bucket without a
public URL, local storage) carries the type its uploader declared. HTML, SVG,
XML and JavaScript files are therefore sent as downloads with
`Content-Security-Policy: sandbox`, so an uploaded page cannot run script as
the app; images open inline as before.

Sign-in limits are better-auth's (three sign-ins or sign-ups per ten seconds
per address, on in production), counted in the RateLimiter Durable Object so
that every isolate sees the same count, and keyed by `cf-connecting-ip`. On a
server without Cloudflare in front, the proxy must set that header itself
(Bunderhost's does); otherwise set `auth.advanced.ipAddress.ipAddressHeaders`. An
app that sets `auth.rateLimit.customStorage`, `auth.rateLimit.storage` or
`auth.secondaryStorage` keeps its own.

## Package subpaths

- `workerstack` — `workerstack()`, the backend declaration
- `workerstack/access`, `workerstack/schema`, `workerstack/typeid`, `workerstack/env`
- `workerstack/libsql` — the database adapter
- `workerstack/vite`, `workerstack/start`, `workerstack/start-auth` — the Vite plugin and TanStack Start integration
- `workerstack/workers` — Worker entry helpers and the Durable Object classes
- `workerstack/client*`, `workerstack/query*`, `workerstack/sync`, `workerstack/live` — clients
- `workerstack/messaging`, `workerstack/email-smtp` — messaging channels
- `workerstack/testing` — `backend.test()` fixtures for `bun test`
- `workerstack/blueprint` — the blueprint schema, for hosts

## Examples

- [`examples/ssr-probe`](https://github.com/kirill-dev-pro/workerstack/tree/main/examples/ssr-probe) — SSR with TanStack Start
- [`examples/workers-probe`](https://github.com/kirill-dev-pro/workerstack/tree/main/examples/workers-probe) — SPA
- [`examples/agent-chat`](https://github.com/kirill-dev-pro/workerstack/tree/main/examples/agent-chat) — an agent chat with durable streaming
- [`examples/todo-solid-native`](https://github.com/kirill-dev-pro/workerstack/tree/main/examples/todo-solid-native) — Solid

## Development

```sh
bun install
bun run test            # package and repository tests
bun run test:workers    # builds the probes and runs them on celld (-- --runtime workerd for workerd)
bun run typecheck:all
```

## License

MIT

## Managed identity on Bunderhost

Applications with Better Auth user, session, account and verification tables
can enable managed providers in their Bunderhost environment settings. The
framework declares its capability in the blueprint and installs the adapter
when Bunderhost supplies `APP_URL` and the sensitive, server-only
`BUNDERHOST_AUTH_CONFIG`. Provider credentials stay in the central identity
service. Set `auth: { managedIdentity: false }` to use a custom adapter.

```ts
import { createStartAuthClient } from 'workerstack/start-auth'

const auth = createStartAuthClient()
const { providers } = await auth.managed.providers()
// Render these providers, then call the selected provider:
await auth.signIn.managed({ provider: providers[0]!.id, callbackURL: '/' })
```

Discovery returns only enabled, configured providers. Refresh discovery to
reflect environment policy changes without rebuilding the application.
`workerstack/managed-auth` exposes the same server adapter for other Better
Auth integrations; `workerstack/managed-auth/client` contains only HTTP browser
helpers. Existing application account-linking policies continue to apply.
