# Changelog

## Unreleased

- Sign-in limits work on a server. better-auth turns them on only in
  production and reads that from `process.env`, which celld does not fill, so
  a Workerstack app on its own server limited no sign-in attempts at all.
  The app's own `NODE_ENV` decides now. Apps on Cloudflare were not affected.
- The app-creating skill sets up linting and formatting with Bun 1.5
  (`bun lint`, `bun fmt`) instead of Uncheck, Oxlint and Oxfmt, and a commit
  hook in `.githooks`. Existing apps need no change.

## 0.8.0

- A stored file the app streams from its own origin can no longer run script
  as the app. A public bucket without a public URL (a host's shared bucket),
  local storage and an R2 binding without a presigner stream the file with
  the type the uploader declared, and sent it `inline`: an SVG or HTML file
  opened from `/api/files/...` ran its scripts with the reader's session.
  Such a file (HTML, SVG, XML, JavaScript, or no type) is now sent as a
  download (`Content-Disposition: attachment`) with
  `Content-Security-Policy: sandbox`, and every streamed file carries
  `X-Content-Type-Options: nosniff`. Images still open inline and an SVG in
  `<img>` still shows. Redirects to a bucket's public URL or a presigned URL
  are unchanged: those files live on the storage provider's origin.
- Sign-in limits hold across isolates. better-auth counts attempts in the
  memory of the isolate that answered, and Cloudflare does not keep a client
  on one isolate: on a deployed app fourteen wrong passwords in a row, each on
  its own connection, all got 401, while the same attempts over one
  connection met the limit of three per ten seconds on the fourth. The
  counters now live in the RateLimiter Durable Object (`/get-session`, read on
  every page load, stays in the isolate), and when that object cannot be
  reached the attempt is counted in the isolate instead of failing. Addresses
  come from `cf-connecting-ip` before `x-forwarded-for`: a caller behind a
  forwarding proxy arrives with two addresses in `x-forwarded-for`, which
  better-auth does not accept, and all such callers shared one bucket. An app
  that sets `auth.rateLimit.customStorage`, `auth.rateLimit.storage`,
  `auth.secondaryStorage` or `auth.advanced.ipAddress.ipAddressHeaders` keeps
  its own. better-auth still turns the limiter on only with
  `NODE_ENV=production`, which a host sets.
  Behind a proxy that passes a client's own `CF-Connecting-IP` through
  (a server not fronted by Cloudflare), that header is whatever the client
  wrote: such a proxy must set it, as Bunderhost's Caddy does, or the app
  sets
  `auth.advanced.ipAddress.ipAddressHeaders`.
- An API call made in the isolate while rendering a page carries the
  visitor's address (`cf-connecting-ip`, `x-forwarded-for`, `x-real-ip`), as
  it already carried the cookie. Such calls arrived with no address at all, so
  every page render counted against one bucket: `rateLimit` keyed them as
  `local`, for all visitors together, and better-auth logged "Rate limiting
  could not determine a client IP" and did the same for the session read.
- Every response carries security headers:
  `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`,
  `Content-Security-Policy: frame-ancestors 'self'` with
  `X-Frame-Options: SAMEORIGIN`, and over HTTPS
  `Strict-Transport-Security: max-age=31536000`. The Worker adds them to pages
  and `/api` responses and leaves a header the app set itself alone.
  **An app that other sites show in a frame** (a Telegram Mini App, an
  embedded widget) must list them, or it stops rendering there:
  `securityHeaders: { frame: ['https://web.telegram.org'] }`; `frame: 'any'`
  sends no frame rule. `hsts` takes `false` or
  `{ maxAge, includeSubDomains, preload }`, `headers` adds or replaces single
  headers (`Permissions-Policy`, a full `Content-Security-Policy`), and
  `securityHeaders: false` sends none.
  HSTS is sent when the request is HTTPS, by its URL or by a proxy's
  `X-Forwarded-Proto: https`.
- `workerstack build` writes `dist/client/_headers`. A host serves static
  files without running the Worker, so the same security headers reach them
  through this file, and Vite's content-hashed files directly in `/assets/`
  get `Cache-Control: public, max-age=31536000, immutable` instead of the
  host's `max-age=0, must-revalidate`, which cost a conditional request per
  file on every page load. An app with its own `public/_headers` keeps it
  untouched; files of the app's own in `public/assets/` switch the year-long
  cache off, because their names do not change with their content.

## 0.7.4

- A Worker's database client sends every statement at once. One libsql
  client serves all requests of an isolate, and libsql held statements past
  its `concurrency` limit (20) until someone else's finished. A request whose
  statement waited behind another request's had nothing of its own pending,
  so workerd canceled it: "The Workers runtime canceled this request because
  it detected that your Worker's code had hung", answered as a 500. It came
  in bursts when many requests shared an isolate, such as a crawler hitting
  SSR pages: up to 11% of one app's requests for hours at a time, in a
  local workerd 15 of 20 concurrent page requests. The adapter now passes
  `concurrency: Infinity`; Cloudflare still limits each request's own open
  connections.

## 0.7.3

- An enqueue from a job handler always reaches the Scheduler instance whose
  alarm runs it. The scheduler app is built once per isolate, and its
  `notify` stayed bound to the instance that built it; when Cloudflare started
  a new instance of the Scheduler in the same isolate, every such enqueue
  logged `[workerstack] jobs.notify failed` with "Cannot perform I/O on behalf
  of a different Durable Object" (the log showed only the stack). The job was
  stored and still ran, since the running alarm claims it on its next pump;
  only the wake-up was lost.

## 0.7.2

- `workerstack blueprint` dates a new blueprint by the workerd that
  `workerstack dev` runs. It wrote today's UTC date as `compatibilityDate`,
  which is often later than the installed workerd supports. workerd refuses
  to start such a Worker and miniflare 5 no longer lowers the date, so the
  first `workerstack dev` of a new app failed: "This Worker requires
  compatibility date 2026-12-02, but the newest date supported by this server
  binary is 2026-11-30". The date is now the build date of the workerd under
  the app's `@cloudflare/vite-plugin` and its miniflare, read from the
  package version, and never later than today. Without the plugin installed
  it is today, as before. An existing blueprint keeps its date: if dev fails
  with that message, set `compatibilityDate` under `application.worker` to
  the supported date or an earlier one, or update `@cloudflare/vite-plugin`.

## 0.7.1

- S3 storage adapters have `erase(key)`: it deletes the key with every version
  and delete marker the bucket keeps, for data a person asked to have erased.
  In a versioned bucket (Tigris snapshots, as Bunderhost creates them) a plain
  `delete` only adds a delete marker and the data stays readable by version
  id. It writes nothing when nothing is stored and returns
  `{ erased, inherited }`. In a forked bucket, versions inherited from the
  source cannot be deleted there: they are counted as `inherited` and the key
  is hidden with a delete marker; erasing it in the source removes it from the
  fork. Optional on `StorageAdapter`; local storage has none, so callers fall
  back to `delete`. Reach it with `storage.bucket(name)?.erase?.(key)`.

## 0.7.0

- Storage can ask its host for a physical bucket per declared bucket:
  `storage.provisioning: 'per-bucket'` writes
  `resources.storage.provisioning: per-bucket` to the blueprint. A host that
  supports it creates a bucket per declared bucket, makes the `public` ones
  publicly readable and passes each with its own key in
  `WORKERSTACK_STORAGE_CONFIG` (JSON: `{ "buckets": { "<name>": { bucket,
  endpoint, region, accessKeyId, secretAccessKey, visibility, publicUrl } } }`).
  Each declared bucket then uses only its own bucket. The config wins over the
  shared `WORKERSTACK_S3_*` bucket and code-level `local`/`s3` settings, a
  declared bucket missing from it stops the app at start, and a malformed one
  names what is wrong. Without it nothing changes, and blueprints of apps that
  do not opt in stay byte for byte the same. Ported from Bunderstack 0.35.0.
- With `provisioning: 'per-bucket'`, bucket names must be 3 to 40 lowercase
  letters, digits and `-`, since they become part of a physical bucket name.
- `storage.getUrl` returns a public bucket's public URL when the bucket has
  one (the host's per-bucket config, or its own `s3.publicUrl`) instead of a
  presigned URL. New `storage.publicUrl(key, { bucket? })` returns that
  permanent URL, or `undefined` for a private bucket or one without a public
  base URL.

## 0.6.0

- `storage.delete(key)` throws `Unknown bucket: <name>` when the key does not
  start with a declared bucket's name, as `storage.upload` already did.
  Before, it dropped the file-meta row and returned, so an app deleting
  `agent-avatars/x.jpg` (an object stored in a bucket under a key outside
  its prefix) believed the file was gone while the object stayed in storage.
  Delete such objects through `storage.bucket(name).delete(key)`. A stale
  meta row for the key is still dropped before the throw.

## 0.5.1

- `presignPut` takes `contentLength`, the upload's exact byte count, and
  signs it as `content-length` in the presigned URL. S3-compatible storage
  then refuses a body of any other size, so an app that checks the size
  before presigning can let browsers upload straight to the bucket instead
  of sending large files through the Worker to count their bytes. Browsers
  send Content-Length for a File or Blob body. Without it the URL takes a
  body of any size, as before; a length that is not a non-negative integer
  throws. R2 with S3 keys presigns the same way.

## 0.5.0

- `email()` declares an email channel without naming its provider; the host
  chooses it. On Bunderhost the project's Messaging tab sends it through
  hosted mail (Amazon SES) or the project's own Resend account and sets each
  channel's sender, with no code change. The host's choice arrives as
  `WORKERSTACK_MESSAGING_CONFIG.email = { send, receive?, channels? }`:
  `send` names the provider, `receive` the one inbound mail comes through
  (the sending one when absent), and `channels.<name>.from` a channel's
  sender, which a `from` declared in code still overrides. With no choice the
  channel captures, as it does locally and in tests. A provider this version
  cannot send through fails at boot rather than dropping mail. `ses()` and
  `resend()` keep pinning the provider. The blueprint lists such a channel
  with `provider: managed`.
- Email providers are a registry, `EMAIL_PROVIDERS` (`ses`, `resend`), so
  adding one is an adapter and an entry. The message journal and inbound
  routes record the provider a message actually went through instead of the
  helper it was declared with.

## 0.4.0

- The jobs table holds work, not history. A queue job's row is deleted the
  moment it succeeds; before, it stayed as `succeeded` for a day, so a busy
  Worker wrote, rewrote and later swept a row for every run on a database
  billed by the row. What remains of a finished attempt is the structured
  `job.*` log line and, new, a run record in the telemetry batch (`jobs[]`:
  type, kind, outcome, attempt, `runAt`, `finishedAt`, duration and the error,
  never the payload), which Bunderhost stores next to the app's logs and lists
  in its Background tab. A refused window (429/503) keeps its run records and
  sends them with the next one, as it does its errors. Failed rows keep their
  30-day retention. The first hourly sweep after upgrading deletes the
  succeeded rows an earlier release left behind, in batches.
- A cron owns one row instead of one per occurrence. Its `dedupeKey` is now
  the constant `@slot` and its `runAt` the slot it last ran or is running for;
  a due minute moves the row with one insert-or-update, which any number of
  isolates may race for. Slots run one at a time per schedule, so
  `catchUp: 'all'` works through missed slots over successive pumps. A
  retrying cron keeps `runAt` on its slot and waits out the backoff in
  `lockedUntil`, which the claim and `nextDueAt` read as "not before" on a
  pending row; the handler's `scheduledFor` is therefore the slot on every
  attempt, not only the first. The Scheduler's alarm is never set on a due
  slot whose row is still busy with the previous one. Per-occurrence rows
  from earlier releases are swept with the succeeded rows.
- `fixture.jobs.inspect()` in tests lists the rows still queued; a job that
  succeeded is no longer among them.
- `TelemetrySink` gains `recordJobRun(event)`; a custom sink must implement it.

## 0.3.1

- Failed background jobs no longer stay in the jobs table forever. Rows that
  end `failed` are deleted 30 days after they finish; succeeded rows keep
  their 24-hour retention. Each row carries the job's full payload and last
  error, so an app whose handler failed on every job grew the table without
  bound. The hourly sweep deletes in batches of 1,000, so the first sweep
  after upgrading does not hold the write lock through one long statement.
- The message journal no longer grows forever. `_bunderstack_messages` rows,
  with their recipients and content, and their `_bunderstack_message_events`
  are deleted 30 days after they were created. Sending or receiving a message
  runs the sweep at most once an hour per isolate; a failed sweep is logged
  and never fails the send. No schema change.

## 0.3.0

Minor release: app-defined Durable Objects. Hosts that render Worker
configs from `WorkerPlan` must update (`durableObjects.migrations` is now
`durableObjects.classes`); Bunderhost does with this release.

- New: app-defined Durable Objects. Declare classes in
  `workerstack({ durableObjects: { DOC_ROOM: DocRoom } })`, keyed by env
  binding; the class name is read from the class. They reach the manifest,
  the blueprint (`application.worker.durableObjects`), `wrangler.json`,
  `workerstack dev` and the host. Extend `DurableObject` from the new
  `workerstack/durable` entry: Cloudflare's class in the Worker (`workerd`
  condition), a stand-in in Bun, where the blueprint generator loads the
  declaration. Package entries export declared classes themselves; a custom
  entry re-exports each from its module. Recipe:
  `docs/recipes/durable-objects.md`, example `examples/doc-room`.
- Change: `wrangler.json` declares Durable Objects with Cloudflare's `exports`
  map instead of `migrations`. The first `wrangler deploy` with it moves an
  existing Worker off migration tags permanently; data is kept (checked on a
  live account). `WorkerPlan.durableObjects.migrations` is replaced by
  `classes`. `workerstack wrangler --celld` writes the config without
  `exports`, which celld refuses.
- Safety: a class may not disappear from the declaration. Deleting one (and
  its data on Cloudflare) takes `{ class, deleted: true }`; the generator and
  `assertNoDroppedDurableObjects` refuse a silent drop, as Cloudflare does.
- `workerstack build` fails when the Worker does not export a class it binds.

## 0.2.9

- Security: requires Better Auth 1.7.16 (`peerDependencies.better-auth`
  `^1.7.16`). Better Auth's security release of 2026-11-03 fixes 12
  advisories in core and plugins; every earlier version, 1.6.x included, is
  affected. Update `better-auth` and every `@better-auth/*` package to
  1.7.16 together with this release. No workerstack API changes.

## 0.2.8

- Fix: a Worker hands a 404 to the static assets only for a page request
  (GET or HEAD outside `/api/`). Every other 404 is returned as the app sent
  it. Before, a POST whose body the app had read (for example a sign-in with
  an unconfigured provider, which Better Auth answers with 404) crashed the
  Worker with "Cannot reconstruct a Request with a used body" (500, error
  1101), and an unknown `/api/` path got the SPA's HTML with 200.

## 0.2.7

- Security: generated CRUD from the `userId` convention is private to the
  row owner. A table with a `userId` column and no access entry used to get
  public list, get and create, so any visitor could page through it. It now
  defaults to `list: 'authenticated'` scoped to the caller's own rows,
  `get: 'owner'` and `create: 'authenticated'`; signed-out callers get 401.
  The same defaults apply to an explicit entry with an owner column that
  leaves `list`, `get` or `create` unset. Declare public reads with
  `{ list: 'public', get: 'public' }`.
- Security: the convention never exposes Better Auth plugin tables
  (`two_factor`, `passkey`, `oauth_*`, `organization`, `member`,
  `invitation`, `team*`, `apikey`, `jwks`, `device_code`, `sso_provider`,
  `wallet_address`; exported as `AUTH_PLUGIN_TABLE_NAMES`) or any table with
  a credential column (`secret`, `password`, `backupCodes`, `privateKey`, or
  a name ending in `token`). Only an explicit access entry exposes one.

## 0.2.6

- Mail from Bunderhost. `ses({ receive: true })` declares a channel that
  accepts the mail Bunderhost routes to it, and
  `jobs.inbound('<channel>', { handler })` gets each message, parsed, as a
  durable job (`InboundEmail`: sender, recipients, subject, text, HTML,
  headers, attachment metadata, `raw()`). Bunderhost delivers to
  `POST /api/_bunderstack/messaging/inbound`, signed with the secret it puts
  in `WORKERSTACK_MESSAGING_CONFIG`; a repeated delivery is a no-op, and the
  route skips the per-IP rate limit since the signature is the gate. The
  blueprint marks the channel `receive: true`, and a receiving channel needs
  exactly one handler. Tests deliver with `t.messaging.<channel>.receive()`.
- `ses()` sends through Amazon SES with one SigV4-signed request; on
  Bunderhost the key, region, configuration set and tenant come from the
  platform. Email messages take `headers` for threading, and `send()` returns
  the `Message-ID` when the provider makes it knowable.
- Hosted sends are tagged with `bunderstack_message_id` and
  `bunderhost_environment_id`, so Bunderhost can match delivery events to the
  journal.

## 0.2.5

- Telemetry the ingest turns away is no longer lost. When Bunderhost answers
  429 or 503, the window goes back into the queue and is sent with the next
  one after `Retry-After`; until then the isolate sends nothing. A crawler
  burst that starts hundreds of isolates a minute used to drop every
  refused window ("telemetry not delivered (Bunderhost answered 429)").
  Other failures still drop the window, as one may have been stored.

## 0.2.4

- An API call an SSR loader makes in the isolate keeps its background work.
  `createIsomorphicFetch` gave the Worker a `waitUntil` that dropped what it
  was handed, so the Scheduler notify of an isolate's first API call and the
  telemetry flush were cancelled when the page response ended: canceled
  Scheduler `/notify` invocations and lost telemetry windows. Worker
  handlers now carry their request's ExecutionContext to such calls. A
  custom Worker entry gets the same with `worker.withContext(ctx, fn)`;
  without it, the call waits up to 2 s for that work.

## 0.2.3

- A Worker isolate starts cheaper, and on a quiet app almost every request
  lands in a fresh one. For airealty.global the first request of an isolate
  costs half as much CPU on API routes (`/api/health` 30 → 14 ms, an RPC
  call 35 → 18 ms) and 19–36% less on SSR and proxied paths. Better Auth,
  your auth builder included, is built on the first auth request or session
  lookup, not at start (Workers only; other hosts and apps with `openapi`
  are unchanged). The hosting manifest is no longer built at start, and the
  oRPC matchers are built on first use.
- A new isolate no longer wakes the Scheduler. Each one pulled the alarm to
  now and set off a one-second retry: two alarms per isolate, about 8.7k a day
  on airealty.global. The start-up notify now only re-arms an alarm chain that
  has no alarm.
- With Bunderhost telemetry configured, `createStartWorker` times SSR without
  starting the app.
- `worker.app(env)` on `createWorker` and `createStartWorker` returns the
  isolate's started app (and registers the env), for SSR entries that used
  an internal request to get it.

## 0.2.2

- An error report carries the errors it wraps. Drizzle reports a failed query
  as "Failed query: …" and keeps the driver's error in `cause`, which was
  dropped, so Bunderhost showed the SQL but never why it failed. The `cause`
  chain now follows the stack as `Caused by:` lines; the message, and with it
  how errors group, is unchanged.

## 0.2.1

- A Worker reports what it saw before it is evicted. Telemetry left an
  isolate only once ten seconds had passed since the isolate started, so the
  first request of a fresh isolate was never sent, and an app without cron
  that gets a request now and then reported nothing at all, errors included.
  The first window of an isolate now goes out at once; later windows still
  wait ten seconds.
- An error goes out with the request that raised it instead of waiting for
  the window. An error captured while an earlier batch was still being sent
  was left in the queue when the request finished, and lost with the isolate.

## 0.2.0

- Reports errors and performance to Bunderhost when the platform supplies
  `BUNDERHOST_TELEMETRY_URL` and `BUNDERHOST_TELEMETRY_TOKEN`: unhandled
  exceptions in API procedures, failed job and cron runs on every attempt,
  SSR renders that throw, and request and job durations as window deltas.
  A Worker has no timer, so the entry flushes through `waitUntil` after each
  request and each scheduler tick. Without the variables nothing is sent.
- `app.telemetry.captureException(error, { source: 'api', … })` reports an
  error the application caught itself.

## 0.1.8

- A queue pump no longer probes every definition. It used to run a
  running-count select and a claim update per declared job and cron on every
  pass, and the scheduler pumps again each time a handler finishes, so an app
  with ten definitions spent ~20 statements per completed job even when only
  one type had work. One grouped read now snapshots due pending and running
  rows per type, and only types with due work and free capacity are claimed.
  An idle pump costs a single statement; expired-lease recovery runs only when
  a running row exists.
- `nextDueAt` reads the earliest pending `run_at` and the earliest running
  lease end in one statement instead of two.

## 0.1.7

- The job queue's claim query no longer scans finished rows. `claim()` filters
  on `type`, `status` and `run_at`, but the widest index was `(type, status)`,
  so SQLite planned the claim through `(type, run_at)` and filtered `status`
  row by row across every finished row of that type. Succeeded rows are kept
  for 24 hours, so a per-minute cron left ~1,440 of them for each claim to walk
  — on one production app a single claim read ~2,100 rows and ran 108,000 times
  a day, 98% of the database's total row reads. The new `bjq_ready`
  `(type, status, run_at)` index makes a claim read only the rows it returns,
  and covers the `(type, status)` running-count probe as a prefix, so
  `bjq_type_status` is dropped.
- The succeeded-row retention sweep no longer scans every succeeded row. It
  filters on `finished_at`, which `bjq_claim` does not carry; the new
  `bjq_reap` `(status, finished_at)` index covers it.

## 0.1.5

- Automatically installs Bunderhost managed identity when the host supplies the
  sensitive server configuration and the application has Better Auth tables.
  Set `auth.managedIdentity: false` to opt out.
- Declares managed identity capabilities in the deployment blueprint and keeps
  its credentials out of client environment access.
- Exposes dynamic providers and provider-specific sign-in through
  `createStartAuthClient().managed.providers()` and `signIn.managed(...)`.
- Publishes the shared server adapter at `workerstack/managed-auth` and the
  browser-only helper at `workerstack/managed-auth/client`.

## 0.1.4

- The new-app skill installs Uncheck, copies editable formatting defaults,
  and configures staged lint/format pre-commit hooks. Full-project checks
  include TypeScript; the hook only runs Oxlint and Oxfmt.
- The README starts with `bunx workerstack skills`, including agent discovery
  and reload guidance for creating an app from an empty directory.

## 0.1.3

- `createApiHandlers(app)` from `workerstack/start` registers `GET`, `HEAD`,
  `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS`. It registered only `GET`,
  `POST`, `PATCH`, and `DELETE`, so TanStack Start sent a `PUT` request to SSR:
  the client got 200 with HTML and the write did not run.
- Expected API errors are no longer logged as
  `[workerstack-api] 500 Internal Server Error`. The response status was
  already correct (for example 401 or 409); only the log was wrong, because
  oRPC v2 errors have no `status` field. Declared errors such as
  `errors.CONFLICT(...)` are also no longer logged as
  `Unhandled error in procedure`. Real 5xx errors are still logged.

## 0.1.2

- Jobs run side by side in the Scheduler. The alarm awaited every handler it
  claimed, and Cloudflare runs one alarm at a time, so a job enqueued while
  another ran waited for it to finish, and per-minute cron stalled for the
  length of the longest job. The alarm now keeps claiming while handlers run,
  and claims a job only if its `maxRuntime` ends before Cloudflare's 15-minute
  alarm cap.
- A cold `workerstack dev` starts. The ssr environment found the app's
  dependencies one request at a time, re-optimized on each, and stopped on a
  chunk the previous pass had deleted (`The file does not exist at
  .../deps_ssr/...`). The Vite plugin now scans the app's code up front.

## 0.1.1

- `workerstack skills` works in a directory with no app yet. It loaded the
  blueprint generator, and through it the backend's optional peers, and failed
  with "Cannot find package 'better-auth'".
- `workerstack skills` also installs `create-workerstack-app`: from an empty
  directory to a live app on Bunderhost.

## 0.1.0

The first stable release of Workerstack.

- `workerstack dev` runs Vite under Node.js and needs Node.js 20 or later.
  Under Bun, miniflare's requests to workerd ignored their dispatcher and went
  to `localhost:80`, so the dev server stopped with `ConnectionRefused` on
  `__vite_plugin_cloudflare_get_export_types__`.
- `workerstack skills` also installs `migrating-to-workerstack`, which audits
  a Bunderstack 0.x app for Workers, moves its code, and cuts its hosting over
  in Bunderhost.

## 0.1.0-beta.1

- The first request in an isolate starts the Scheduler, so jobs and cron run
  on hosts that create no Cron Triggers.

## 0.1.0-beta.0

First release of Workerstack, split from the Workers rewrite of Bunderstack
(`bunderstack@1.0.0-beta.4`). Changes against that release:

- The package, CLI, imports, Vite plugin, and blueprint file are renamed to
  `workerstack` (`workerstack.blueprint.yaml`, `virtual:workerstack/backend`,
  `WORKERSTACK_*` environment variables). Internal table names stay the same.
- SQLite only (libsql locally, Turso when hosted). Postgres, PGlite, and the
  Bun database drivers are removed.
- Image transforms are removed: they need `Bun.Image`, which Workers lack.
