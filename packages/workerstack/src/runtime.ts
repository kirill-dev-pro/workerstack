import type { AnyRouter as AnyORPCRouter } from '@orpc/server'
// src/runtime.ts
import type { Auth } from 'better-auth'

import { SmartCoercionHandlerPlugin } from '@orpc/json-schema'
import { OpenAPIGenerator, OpenAPIGeneratorError } from '@orpc/openapi'
import { OpenAPIHandler } from '@orpc/openapi/fetch'
import { RPCHandler } from '@orpc/server/fetch'
import { ValibotToJsonSchemaConverter } from '@orpc/valibot'

import type { AuthSessionResolver, SessionUserConfig } from './access'
import type { TableAccessInput } from './access'
import type { RealtimeApiRouter } from './api/realtime-router'
import type {
  CrudApiRouterFor,
  MergeApiRouterTypes,
  UnifiedApiRouter,
} from './api/types'
import type { RuntimeTestingHandle } from './backend-internals'
import type { DatabaseConnection } from './database/adapter'
import type { DbFor } from './db'
import type { EmailFacade } from './email'
import type {
  WorkerstackJobsBuilder,
  EnqueueOptions,
  JobsDefs,
  JobsFacade,
} from './jobs/index'
import type { MessagingConfig, MessagingFacadesFor } from './messaging'
import type { MessagingAdapter } from './messaging/runtime'
import type {
  ResolvedStorageBuckets,
  StorageConfigInput,
} from './storage/buckets'
import type { StorageAdapter } from './storage/index'

import { validateAndResolveAccess } from './access'
import { createApiContext } from './api/context'
import { buildCrudApiRouter } from './api/crud-router'
import { mergeOpenAPISpecs } from './api/openapi'
import { buildRealtimeApiRouter } from './api/realtime-router'
import { buildApiRegistry, normalizeForeignOpenAPISpec } from './api/registry'
import { buildApiRouter } from './api/router'
import { buildStorageApiRouter } from './api/storage-router'
import { withManagedIdentity } from './auth'
import {
  createAuth,
  type WorkerstackAuth,
  lazyAuth,
  missingAuthModels,
  toAuthSessionResolver,
  withEmailAuthDefaults,
  withPasswordDefaults,
} from './auth'
import { withRateLimitDefaults } from './auth-rate-limit'
import {
  resolveConfig,
  type BetterAuthConfig,
  type WorkerstackConfig,
} from './config'
import { resolveAuthConfig } from './config'
import { createDb } from './db'
import { assertSqliteSchema } from './dialect'
import { type EnvConfigInput, type ValidatedEnv } from './env'
import { httpStatusOf } from './errors'
import { buildHandler } from './handler'
import { withInternalTables } from './internal-tables'
import {
  createJobRunner,
  enqueueJob,
  enqueueTarget,
  type PumpOptions,
  type PumpResult,
  resolveRunAt,
} from './jobs/index'
import { Lifecycle, type LifecycleStatus } from './lifecycle'
import { consoleLogger, type WorkerstackLogger } from './logging'
import { createInboundReceiver, type InboundRoute } from './messaging/inbound'
import {
  createMessaging,
  managedConfig,
  receivingFor,
} from './messaging/runtime'
import { isMessagingDescriptor } from './messaging/types'
import { resolvePlatform, type Platform } from './platform'
import {
  PROVISION_INTERNALS,
  type WithProvisionInternals,
} from './provision-internals'
import { buildReadinessReport } from './readiness'
import { createReadinessProbes } from './readiness-probes'
import {
  createRealtimeFacade,
  type RealtimeFacade,
  type RealtimeTransport,
} from './realtime/facade'
import { createMemoryRealtimePublisher } from './realtime/publisher'
import {
  STORAGE_SWEEP_JOB_NAME,
  STORAGE_SWEEP_SCHEDULE,
} from './storage/background'
import { deleteStoredFile } from './storage/delete'
import { deleteFileMetaRow, insertReadyFile } from './storage/file-meta'
import { createStorageOperations } from './storage/operations'
import { createBucketStorages } from './storage/registry'
import { sweepOrphans } from './storage/sweep'
import { telemetryMiddleware } from './telemetry/middleware'
import {
  createTelemetry,
  noopTelemetry,
  type Telemetry,
  telemetryFromEnv,
} from './telemetry/telemetry'
import { WORKERSTACK_VERSION } from './version'

/** Base Better Auth contract used by framework internals and API context. */
export type AuthInstance = Auth

export type RuntimeOverrides = {
  database?: DatabaseConnection
  resolvedStorage?: ResolvedStorageBuckets
  messagingAdapters?: Record<string, MessagingAdapter>
  authResolver?: AuthSessionResolver
  logger?: WorkerstackLogger
  /** Host services; see src/platform.ts. */
  platform?: Partial<Platform>
  /**
   * Build Better Auth (the app's auth builder included) on first use instead
   * of at start. A Worker isolate then serves public requests without it; a
   * misconfigured auth fails the first auth request instead of the start.
   */
  deferAuth?: boolean
  /** Private callback used by backend.test(); never exposed on the app. */
  captureTestingHandle?: (handle: RuntimeTestingHandle) => void
}

/** Default age before an unconfirmed `pending` file is treated as an orphan. */
const DEFAULT_PENDING_TTL_MS = 30 * 60_000
/**
 * Public storage facade exposed as `app.storage`. Object-level operations live
 * on the per-bucket adapters; this surface offers the app-wide deletes that
 * must also clean the file-meta row.
 */
export interface StorageFacade {
  /**
   * Delete a file row and purge all underlying storage derivatives. The key must start with
   * a declared bucket's name; any other key throws `Unknown bucket`.
   */
  delete(fileId: string): Promise<void>
  /** Low-level access to the underlying storage adapter for a bucket. */
  bucket(name: string): StorageAdapter | undefined
  /**
   * Reap stale `pending` uploads older than `olderThanMs` (default 30m). Runs
   * only when explicitly invoked by the host or local scheduler. Returns
   * the count reaped.
   */
  sweep(olderThanMs?: number): Promise<number>
  /**
   * Get a public or presigned download URL for a file key.
   * A public bucket with a public base URL (a per-bucket platform's public
   * bucket, or a bucket's own `s3.publicUrl`) gives its public URL. Otherwise a
   * presigned S3 URL when S3 is configured, or the local proxy route
   * `/api/files/...` in development.
   */
  getUrl(
    key: string,
    opts?: { bucket?: string; expiresIn?: number },
  ): Promise<string>
  /**
   * The permanent public URL of a file in a public bucket, for pages, emails and
   * link previews. Undefined when the bucket is private or has no public base
   * URL (then use `getUrl` or `/api/files/<key>`). The bucket is the key's first
   * path segment unless `opts.bucket` names it.
   */
  publicUrl(key: string, opts?: { bucket?: string }): string | undefined
  /**
   * Upload bytes as a ready file and register it in file_meta so it is
   * accessible via `GET /api/files/<key>`. Use this for server-generated
   * files (e.g. generated PDFs) that are not uploaded by end-users.
   */
  upload(
    key: string,
    body: ArrayBuffer | Uint8Array,
    contentType: string,
    opts?: { ownerId?: string; filename?: string },
  ): Promise<void>
}

/** Bucket names declared in a storage config; `string` when unknowable. */
export type BucketNamesOf<TStorage> = TStorage extends {
  buckets: infer B extends Record<string, unknown>
}
  ? keyof B & string
  : string

export type WorkerstackApp<
  TSchema extends Record<string, unknown>,
  TAccess extends Record<string, TableAccessInput> | undefined = undefined,
  TBuckets extends string = string,
  TEnv extends EnvConfigInput | undefined = undefined,
  TJobsDefs extends JobsDefs | undefined = undefined,
  TCustomApiRouter extends AnyORPCRouter | undefined = undefined,
  TRealtime = undefined,
  TMessaging extends MessagingConfig | undefined = undefined,
  TAuthConfig extends BetterAuthConfig = BetterAuthConfig,
> = {
  handler: (req: Request) => Promise<Response>
  db: DbFor<TSchema>
  auth: WorkerstackAuth<TAuthConfig>
  storage: StorageFacade
  /** Validated env: workerstack's base vars plus the config's `env` extension. */
  env: ValidatedEnv<TEnv>
  /** Named, provider-specific outbound messaging channels. */
  messaging: MessagingFacadesFor<TMessaging>
  /** Job queue facade; always present — enqueue throws when jobs aren't configured. */
  jobs: JobsFacade<
    TJobsDefs extends JobsDefs ? TJobsDefs : Record<never, never>,
    TSchema
  >
  /** Typed custom row publication; enabled=false/no-op when realtime is off. */
  realtime: RealtimeFacade<TSchema>
  /**
   * Error and performance reporting to Bunderhost. A no-op without the
   * platform's variables; `captureException` lets application code report
   * what it caught and handled itself.
   */
  telemetry: Telemetry
  close(): Promise<void>
  readonly status: LifecycleStatus
  readonly signal: AbortSignal
  /**
   * Type-only carrier for client inference (`createClient<typeof app>()`).
   * Never assigned at runtime.
   */
  readonly $inferClient?: {
    schema: TSchema
    access: TAccess
    buckets: TBuckets
    api: MergeApiRouterTypes<
      UnifiedApiRouter<
        CrudApiRouterFor<
          TSchema,
          TAccess,
          [TRealtime] extends [false | undefined] ? false : true
        >,
        TCustomApiRouter
      >,
      [TRealtime] extends [false | undefined] ? {} : RealtimeApiRouter
    >
  }
}

export function materializeWorkerstack<
  TSchema extends Record<string, unknown>,
  const TAccess extends Record<string, TableAccessInput> | undefined =
    undefined,
  const TStorage extends StorageConfigInput | undefined = undefined,
  const TEnv extends EnvConfigInput | undefined = undefined,
  const TJobsDefs extends JobsDefs | undefined = undefined,
  TCustomApiRouter extends AnyORPCRouter | undefined = undefined,
  const TRealtime extends WorkerstackConfig<
    TSchema,
    TAccess,
    TStorage,
    TEnv,
    TCustomApiRouter
  >['realtime'] = undefined,
  const TMessaging extends MessagingConfig | undefined = undefined,
  const TAuthConfig extends BetterAuthConfig = BetterAuthConfig,
  const TSession extends
    | SessionUserConfig<Record<string, unknown>>
    | undefined = undefined,
>(
  options: WorkerstackConfig<
    TSchema,
    TAccess,
    TStorage,
    TEnv,
    TCustomApiRouter,
    TAuthConfig,
    TSession
  > & {
    realtime?: TRealtime
    messaging?: TMessaging
    jobs?:
      | TJobsDefs
      | ((
          j: WorkerstackJobsBuilder<TSchema, ValidatedEnv<TEnv>, TMessaging>,
        ) => TJobsDefs)
  },
  source: Record<string, string | undefined>,
  overrides?: RuntimeOverrides,
  env?: ValidatedEnv<TEnv>,
): Promise<
  WorkerstackApp<
    TSchema,
    TAccess,
    BucketNamesOf<TStorage>,
    TEnv,
    TJobsDefs,
    TCustomApiRouter,
    TRealtime,
    TMessaging,
    TAuthConfig
  >
>
export async function materializeWorkerstack<
  TSchema extends Record<string, unknown>,
  const TAccess extends Record<string, TableAccessInput> | undefined =
    undefined,
  const TStorage extends StorageConfigInput | undefined = undefined,
  const TEnv extends EnvConfigInput | undefined = undefined,
  TCustomApiRouter extends AnyORPCRouter | undefined = undefined,
  const TRealtime extends WorkerstackConfig<
    TSchema,
    TAccess,
    TStorage,
    TEnv,
    TCustomApiRouter
  >['realtime'] = undefined,
  const TMessaging extends MessagingConfig | undefined = undefined,
  const TAuthConfig extends BetterAuthConfig = BetterAuthConfig,
  const TSession extends
    | SessionUserConfig<Record<string, unknown>>
    | undefined = undefined,
>(
  options: WorkerstackConfig<
    TSchema,
    TAccess,
    TStorage,
    TEnv,
    TCustomApiRouter,
    TAuthConfig,
    TSession
  > & {
    realtime?: TRealtime
    messaging?: TMessaging
    jobs?:
      | JobsDefs
      | ((
          j: WorkerstackJobsBuilder<TSchema, ValidatedEnv<TEnv>, TMessaging>,
        ) => JobsDefs)
  },
  source: Record<string, string | undefined>,
  overrides: RuntimeOverrides = {},
  inspectedEnv?: ValidatedEnv<TEnv>,
): Promise<
  WorkerstackApp<
    TSchema,
    TAccess,
    BucketNamesOf<TStorage>,
    TEnv,
    JobsDefs | undefined,
    TCustomApiRouter,
    TRealtime,
    TMessaging,
    TAuthConfig
  >
> {
  const logger = overrides.logger ?? consoleLogger
  const platform = resolvePlatform(overrides.platform)
  assertSqliteSchema(options.schema)
  const jobsDefs = options.jobs as JobsDefs | undefined
  if (!inspectedEnv) {
    throw new Error('[workerstack] runtime requires an inspected environment')
  }
  const env = inspectedEnv
  const resolvedConfig = resolveConfig(options, env, source)
  const config = {
    ...resolvedConfig,
    database: overrides.database
      ? { ...resolvedConfig.database, ...overrides.database }
      : resolvedConfig.database,
    storage: overrides.resolvedStorage ?? resolvedConfig.storage,
  }
  // Merge workerstack's internal tables (file-meta, idempotency) into the
  // schema used for the db client + provisioning. CRUD/access stay on the USER
  // schema so internal tables never get a CRUD route.
  const mergedSchema = withInternalTables(options.schema)
  const lifecycle = new Lifecycle()
  // Reports to Bunderhost only when the platform supplied the two variables.
  // A Worker has no timer: the entry calls `telemetry.flushIfDue()` through
  // `waitUntil` after each request and each scheduler tick.
  const telemetryConfig = telemetryFromEnv(env, {
    runtime: 'workerstack',
    version: WORKERSTACK_VERSION,
  })
  const telemetry: Telemetry = telemetryConfig
    ? (platform.telemetry ??
      createTelemetry(telemetryConfig, { logger, intervalMs: 10_000 }))
    : noopTelemetry
  if (telemetryConfig) lifecycle.add(() => telemetry.stop())
  const {
    db,
    driver,
    close: closeDatabase,
  } = await createDb(mergedSchema, config.database)
  const messaging = createMessaging(
    (options.messaging ?? {}) as MessagingConfig,
    {
      env,
      db,
      adapterOverrides: overrides.messagingAdapters,
    },
  ) as MessagingFacadesFor<TMessaging>
  if (closeDatabase) lifecycle.add(closeDatabase)
  try {
    // `db` is typed with the merged schema (user tables + internal tables) so the
    // storage/idempotency code can query the internal tables. The public surface
    // and CRUD only expose the USER schema. TS can widen the merged-schema db type
    // on its own (storage/auth pass `db` directly), but it can't *narrow* a
    // generic schema view, so this single intentional cast produces the
    // user-facing db type. See `app.db` / crud below.
    const userDb = db as unknown as DbFor<TSchema>
    const authEmail =
      options.messaging?.email?.kind === 'email'
        ? ((messaging as Record<string, unknown>).email as EmailFacade)
        : undefined
    const setupAuth = () => {
      // An `auth` builder gets the user-facing db, so better-auth hooks in
      // another file can write through the app's own connection without
      // importing the app.
      const authConfig = withManagedIdentity(
        resolveAuthConfig(config.auth, { db: userDb, env }),
        env,
        options.schema as Record<string, unknown>,
      )
      const buildAuth = () =>
        createAuth<TAuthConfig>(
          db,
          withEmailAuthDefaults(
            withPasswordDefaults(
              // Only a store the host supplied is shared between isolates.
              withRateLimitDefaults(
                authConfig,
                overrides.platform?.rateLimit,
                env.NODE_ENV === 'production',
              ),
            ),
            authEmail ?? ({ send: async () => ({}) } satisfies EmailFacade),
            Boolean(authEmail),
          ),
          options.schema as Record<string, unknown>,
        )
      // Internal routers consume the narrow AuthSessionResolver contract, not
      // the raw better-auth instance. app.auth still exposes `auth` unchanged.
      // An app whose schema declares no better-auth models runs no
      // better-auth at all: no resolver (every session is null), no
      // `/api/auth` routes, no auth OpenAPI, and the instance behind
      // `app.auth` is only built if something touches it.
      const missingModels = missingAuthModels(
        options.schema as Record<string, unknown>,
        authConfig,
      )
      const enabled = missingModels.length === 0
      if (!enabled && options.auth !== undefined) {
        logger.warn(
          `[workerstack] auth is configured, but the schema is ` +
            `missing better-auth tables: ${missingModels
              .map((model) => `\`${model}\``)
              .join(', ')}. Every session resolves to null and /api/auth is ` +
            `not served until they are part of the schema.`,
        )
      }
      const instance = enabled ? buildAuth() : lazyAuth(buildAuth)
      return {
        enabled,
        auth: instance,
        resolver: enabled
          ? toAuthSessionResolver(instance as unknown as Auth, options.session)
          : undefined,
      }
    }
    // The OpenAPI document includes better-auth's routes, so it needs auth now.
    const deferAuth = overrides.deferAuth === true && !options.openapi
    let authSetup = deferAuth ? undefined : setupAuth()
    const getAuthSetup = () => (authSetup ??= setupAuth())
    const auth = deferAuth
      ? lazyAuth(() => getAuthSetup().auth)
      : authSetup!.auth
    const declaredAuthResolver: AuthSessionResolver | undefined =
      options.authResolver ??
      (deferAuth
        ? {
            api: {
              getSession: ({ headers }: { headers: Headers }) =>
                getAuthSetup().resolver?.api.getSession({ headers }) ??
                Promise.resolve(null),
            },
          }
        : authSetup!.resolver)
    const authResolver = overrides.authResolver
      ? {
          api: {
            async getSession({ headers }: { headers: Headers }) {
              return (
                (await overrides.authResolver!.api.getSession({ headers })) ??
                (await declaredAuthResolver?.api.getSession({ headers })) ??
                null
              )
            },
          },
        }
      : declaredAuthResolver
    const resolvedAccess = validateAndResolveAccess(
      options.schema,
      options.access,
    )
    const realtimeBufferSize =
      typeof config.realtime === 'object'
        ? config.realtime.bufferSize
        : undefined
    const realtimeResumeSeconds =
      typeof config.realtime === 'object'
        ? config.realtime.resumeSeconds
        : undefined
    const publisher = config.realtime
      ? (platform.realtime ??
        createMemoryRealtimePublisher({
          maxBufferedEvents: realtimeBufferSize,
          resumeSeconds: realtimeResumeSeconds,
        }))
      : undefined
    const runtimeRealtimeTransport: RealtimeTransport = !publisher
      ? 'disabled'
      : platform.realtime
        ? 'platform'
        : 'memory'
    const realtime = createRealtimeFacade<TSchema>(
      publisher,
      runtimeRealtimeTransport,
      options.schema,
    )
    const registry = createBucketStorages(config.storage, platform.storage)
    const storageOperations = createStorageOperations({
      registry,
      db,
    })
    const storageApiRouter = buildStorageApiRouter(registry, storageOperations)
    const realtimeApiRouter = buildRealtimeApiRouter(publisher, resolvedAccess)
    const storage: StorageFacade = {
      async delete(fileId) {
        const bucketName = fileId.split('/')[0] ?? ''
        const entry = registry.get(bucketName)
        if (!entry) {
          // No declared bucket holds this key, so no object can be deleted. Drop a stale
          // meta row, then say so: returning quietly here let an app believe files were
          // gone that were never touched.
          await deleteFileMetaRow(db, fileId)
          throw new Error(
            `Unknown bucket: ${bucketName} (storage.delete takes "<bucket>/..." keys; ` +
              'delete an object stored under another key with storage.bucket(name).delete(key))',
          )
        }
        await deleteStoredFile(entry.adapter, db, fileId)
      },
      bucket(name) {
        return registry.get(name)?.adapter
      },
      sweep(olderThanMs = DEFAULT_PENDING_TTL_MS) {
        return sweepOrphans(registry, db, olderThanMs)
      },
      publicUrl(key, opts = {}) {
        const entry = registry.get(opts.bucket ?? key.split('/')[0] ?? '')
        if (entry?.bucket.visibility !== 'public') return undefined
        return entry.adapter.publicUrlFor?.(key)
      },
      async getUrl(key, opts = {}) {
        const bucketName =
          opts.bucket ?? key.split('/')[0] ?? config.storage.defaultBucket
        const entry = registry.get(bucketName)
        const adapter = entry?.adapter
        if (entry?.bucket.visibility === 'public') {
          const url = adapter?.publicUrlFor?.(key)
          if (url) return url
        }
        if (adapter?.presignGet) {
          return adapter.presignGet(key, {
            expiresIn: opts.expiresIn ?? 3600,
          })
        }
        return `/api/files/${key}`
      },
      async upload(key, body, contentType, opts = {}) {
        const bucketName = key.split('/')[0] ?? ''
        const adapter = registry.get(bucketName)?.adapter
        if (!adapter) throw new Error(`Unknown bucket: ${bucketName}`)
        const u8 = body instanceof Uint8Array ? body : new Uint8Array(body)
        const buf: ArrayBuffer = u8.buffer.slice(
          u8.byteOffset,
          u8.byteOffset + u8.byteLength,
        ) as ArrayBuffer
        await adapter.upload(key, buf, contentType)
        await insertReadyFile(db, {
          fileId: key,
          bucket: bucketName,
          ownerId: opts.ownerId ?? null,
          scopeJson: null,
          filename: opts.filename ?? key.split('/').at(-1) ?? null,
          contentType,
          size: buf.byteLength,
        })
      },
    }
    const storageConfigured = Boolean(options.storage)
    // The storage sweep used to be a hardcoded maintenance route. It is an
    // ordinary cron now, so it inherits retries, timeout and onFailed.
    const resolvedDefs: JobsDefs | undefined = storageConfigured
      ? {
          ...jobsDefs,
          [STORAGE_SWEEP_JOB_NAME]: {
            kind: 'cron',
            schedule: STORAGE_SWEEP_SCHEDULE,
            handler: async () => {
              await storage.sweep()
            },
          },
        }
      : jobsDefs

    const jobRunner = resolvedDefs
      ? createJobRunner({
          db,
          defs: resolvedDefs,
          ctx: { db: userDb, env, messaging, storage, realtime },
          logger,
          telemetry,
        })
      : undefined
    let enqueueNow: number | undefined
    const jobs = {
      async enqueue(name: string, input?: unknown, opts?: EnqueueOptions) {
        if (!resolvedDefs) {
          throw new Error(
            '[workerstack] no jobs configured — add a `jobs` key to workerstack',
          )
        }
        const { tx, ...enqueueOptions } = opts ?? {}
        const result = await enqueueJob(
          enqueueTarget(db, tx),
          resolvedDefs,
          name,
          input,
          enqueueOptions,
          enqueueNow,
        )
        const runAt = resolveRunAt(enqueueOptions, enqueueNow ?? Date.now())
        try {
          await platform.jobs.notify(runAt)
        } catch (error) {
          // The row is committed; a host that missed this wake still finds the
          // job through nextDueAt on its next safety tick.
          logger.error('[workerstack] jobs.notify failed:', error)
        }
        return result
      },
      tick(now?: number) {
        return jobRunner
          ? jobRunner.tick(now)
          : Promise.resolve({ claimed: 0, ran: 0, failed: 0 })
      },
      /**
       * Claim and start due work without waiting for it to finish: for a
       * host that keeps running while handlers do (the Scheduler object).
       */
      pump(now?: number, opts?: PumpOptions): Promise<PumpResult> {
        return jobRunner
          ? jobRunner.pump(now, opts)
          : Promise.resolve({ claimed: 0 })
      },
      nextDueAt(now: number = Date.now(), until: number = now + 86_400_000) {
        return jobRunner
          ? jobRunner.nextDueAt(now, until)
          : Promise.resolve(null)
      },
    }
    if (jobRunner) jobRunner.setJobsFacade(jobs)
    const inboundRoutes = resolveInboundRoutes(
      (options.messaging ?? {}) as MessagingConfig,
      resolvedDefs,
      env,
    )
    const inbound =
      inboundRoutes.length > 0
        ? createInboundReceiver({
            db,
            routes: inboundRoutes,
            enqueue: (name, input, opts) => jobs.enqueue(name, input, opts),
          })
        : undefined
    overrides.captureTestingHandle?.({
      receive: async (payload) => {
        if (!inbound) {
          throw new Error(
            '[workerstack] no channel receives mail — declare one with receive: true and a jobs.inbound handler',
          )
        }
        return inbound.accept(payload)
      },
      async tick(now) {
        const previous = enqueueNow
        enqueueNow = now
        try {
          return await jobs.tick(now)
        } finally {
          enqueueNow = previous
        }
      },
      inspect: (now) =>
        jobRunner
          ? jobRunner.inspect(now)
          : Promise.resolve({ runnable: 0, failed: [], jobs: [] }),
    })
    const crudApiRouter = buildCrudApiRouter<
      TSchema,
      TAccess,
      [TRealtime] extends [false | undefined] ? false : true
    >(options.schema, userDb, {
      access: resolvedAccess,
      idempotency: options.idempotency,
      realtime,
      livePublisher: publisher,
    })

    const customApiRouter = options.api as TCustomApiRouter | undefined

    const readinessProbes = createReadinessProbes(userDb)
    const queueJobsDeclared = Object.values(options.jobs ?? {}).some(
      (def) => def.kind === 'job',
    )
    const readiness = () =>
      buildReadinessReport({
        ...readinessProbes,
        queueJobsDeclared,
        ...(env.WORKERSTACK_REVISION === undefined
          ? {}
          : { revision: env.WORKERSTACK_REVISION }),
      })

    const nativeRouter = buildApiRouter({
      crud: crudApiRouter as Record<string, unknown>,
      storage: storageApiRouter as Record<string, unknown>,
      realtime: realtimeApiRouter as Record<string, unknown> | undefined,
      custom: customApiRouter as Record<string, unknown> | undefined,
      // Outermost, so every procedure is timed and an unhandled throw is
      // captured regardless of what the application's middleware does.
      middleware: telemetry.enabled
        ? [telemetryMiddleware(telemetry), ...(options.middleware ?? [])]
        : options.middleware,
      readiness,
    }) as any

    const authOpenAPISpecRaw =
      options.openapi &&
      authSetup?.enabled &&
      auth.api &&
      'generateOpenAPISchema' in auth.api &&
      typeof auth.api.generateOpenAPISchema === 'function'
        ? await auth.api.generateOpenAPISchema()
        : undefined

    const authOpenAPISpec = authOpenAPISpecRaw
      ? normalizeForeignOpenAPISpec(authOpenAPISpecRaw, {
          prefix: '/api/auth',
          source: 'auth',
        })
      : undefined

    await buildApiRegistry({
      nativeRouter,
      foreignSpecs: authOpenAPISpec ? [authOpenAPISpec] : [],
      reservedCoreHandles: new Set([
        'health',
        'readiness',
        ...(publisher ? ['realtime.changes'] : []),
        ...[...registry.keys()].flatMap((name) =>
          [
            'prepareUpload',
            'upload',
            'confirmUpload',
            'download',
            'delete',
          ].map((operation) => `files.${name}.${operation}`),
        ),
      ]),
    })

    const valibotConverter = new ValibotToJsonSchemaConverter()

    const combinedOpenAPISpec = options.openapi
      ? mergeOpenAPISpecs({
          nativeSpec: await new OpenAPIGenerator({
            converters: [
              valibotConverter,
              {
                condition: (schema: any) =>
                  Boolean(
                    schema?.['~standard'] && !schema['~standard'].jsonSchema,
                  ),
                convert: (schema: any) => {
                  const vendor = schema?.['~standard']?.vendor ?? 'unknown'
                  throw new OpenAPIGeneratorError(
                    `No JSON Schema converter is configured for Standard Schema vendor "${vendor}"`,
                  )
                },
              },
            ],
          }).generate(nativeRouter),
          authSpec: authOpenAPISpec,
        })
      : undefined

    // Each handler indexes every procedure when it is constructed. A Worker
    // isolate often serves one kind of request, so build each on first use.
    let openapiHandlerInstance: OpenAPIHandler<any> | undefined
    const openapiHandler = () =>
      (openapiHandlerInstance ??= new OpenAPIHandler(nativeRouter, {
        // Query strings and form bodies are strings; this coerces them to the
        // types each procedure's input schema declares, so schemas stay honest
        // (`v.number()`, not a string-union pipe) and REST matches RPC.
        plugins: [
          new SmartCoercionHandlerPlugin({ converters: [valibotConverter] }),
        ],
        customErrorResponseBodyEncoder: (error: any) => {
          // oRPC v2 errors have no `status`; derive it from the code, as the
          // handler does, so only real 5xx responses get this label.
          if (httpStatusOf(error) >= 500) {
            logger.error(
              '[workerstack-api] 500 Internal Server Error:',
              error?.cause ?? error,
            )
          }
          return {
            error: error.message,
            code: error.data?.code ?? error.code,
            // oRPC reports schema failures as `data.issues`; forwarding them tells
            // the client which field was rejected instead of just "invalid".
            ...(error.data?.details !== undefined
              ? { details: error.data.details }
              : error.data?.issues !== undefined
                ? { details: error.data.issues }
                : {}),
          }
        },
        interceptors: [
          async (options) => {
            const res = await options.next()
            if (options.context.resHeaders) {
              options.context.resHeaders.forEach(
                (v: string, k: string) => (res.headers[k] = v),
              )
            }
            return res
          },
        ],
      }))
    // No custom error encoding here: the RPC protocol owns its error body, and
    // `mapWorkerstackErrors` already logs unhandled procedure errors for every
    // transport before rethrowing them.
    let rpcHandlerInstance: RPCHandler<any> | undefined
    const rpcHandler = () =>
      (rpcHandlerInstance ??= new RPCHandler(nativeRouter))

    const apiHandler = async (req: Request): Promise<Response | null> => {
      const urlString = typeof req === 'string' ? (req as string) : req.url
      if (!urlString) return null
      const url = new URL(urlString, 'http://localhost')
      if (
        combinedOpenAPISpec &&
        url.pathname === '/api/openapi.json' &&
        req.method === 'GET'
      ) {
        return new Response(JSON.stringify(combinedOpenAPISpec), {
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const apiCtx = createApiContext(
        {
          db: userDb,
          env,
          storage,
          messaging,
          jobs,
          realtime,
          auth: auth as unknown as AuthInstance,
          authResolver,
          logger,
        },
        req,
      )

      if (url.pathname.startsWith('/api/rpc')) {
        const res = await rpcHandler().handle(req, {
          prefix: '/api/rpc',
          context: apiCtx,
        })
        if (res.matched) return res.response
      }

      const openapiRes = await openapiHandler().handle(req, {
        context: apiCtx,
      })
      if (openapiRes.matched) return openapiRes.response

      return null
    }

    const handler = buildHandler({
      // Without auth models `/api/auth` is an ordinary API path.
      authHandler: deferAuth
        ? async (req) => {
            const setup = getAuthSetup()
            return setup.enabled ? setup.auth.handler(req) : null
          }
        : authSetup!.enabled
          ? (req) => auth.handler(req)
          : undefined,
      apiHandler,
      inboundHandler: inbound ? (req) => inbound.handle(req) : undefined,
      rateLimit: options.rateLimit,
      rateLimitStore: platform.rateLimit,
    })

    const app: WorkerstackApp<
      TSchema,
      TAccess,
      BucketNamesOf<TStorage>,
      TEnv,
      JobsDefs | undefined,
      TCustomApiRouter,
      TRealtime,
      TMessaging,
      TAuthConfig
    > = {
      handler,
      // Internal tables live on the runtime db but stay out of the public type.
      db: userDb,
      auth,
      storage,
      env,
      messaging,
      realtime,
      // Runtime facade is untyped (JobsRuntimeFacade); the generic-typed field
      // narrows `enqueue` per-app from the declared job defs — same relationship
      // as `userDb` above.
      jobs: jobs as never,
      telemetry,
      close: () => lifecycle.close(),
      get status() {
        return lifecycle.status
      },
      signal: lifecycle.signal,
    }

    // Hidden handle for the optional `workerstack/provision` entry. Kept off the
    // public type so provisioning stays opt-in (and drizzle-kit out of this
    // module graph).
    ;(app as WithProvisionInternals)[PROVISION_INTERNALS] = {
      db,
      schema: mergedSchema,
      databaseUrl: config.database.url,
      migrationsFolder: config.database.migrations,
      driver,
      adapter: config.database.adapter,
    }

    return app
  } catch (cause) {
    try {
      await lifecycle.close()
    } catch (cleanupCause) {
      throw new AggregateError(
        [cause, cleanupCause],
        '[workerstack] application initialization failed and cleanup failed',
      )
    }
    throw cause
  }
}

export { listSpec } from './api/list-spec'
export type { ListSpecOptions } from './api/list-spec'
export type { WorkerstackDb, WorkerstackTx } from './db'
export { MAX_LIST_LIMIT } from './list-query'
export { WorkerstackError } from './errors'
export type { WorkerstackErrorCode } from './errors'
export { resolveConfig, resolveAuthConfig, defineAuth } from './config'
export type {
  AuthConfigContext,
  AuthConfigFactory,
  AuthConfigInput,
  BetterAuthConfig,
  WorkerstackConfig,
  ResolvedConfig,
} from './config'
export { validateEnv, createClientEnv, WorkerstackEnvError } from './env'
export type { EnvConfigInput, BaseEnv, ValidatedEnv } from './env'
export { buildManifest, parseManifest } from './manifest'
export type { WorkerstackManifest, ManifestEnvVar } from './manifest'
export type { EmailMessage, EmailAdapter } from './email'
export { createJobsBuilder } from './jobs/index'
export type {
  WorkerstackJobContext,
  WorkerstackJobsBuilder,
  BackgroundDefinition,
  BackgroundDefs,
  CronDefinition,
  CronInvocation,
  DedupeUntil,
  EnqueueOptions,
  EnqueueTransaction,
  JobContext,
  JobDefinition,
  JobsDefs,
  JobsFacade,
  JobsRuntimeFacade,
  QueueJobDefinition,
  QueueJobKeys,
  TypedEnqueueOptions,
} from './jobs/index'
export {
  defineSessionUser,
  defineAccess,
  validateAndResolveAccess,
  checkAccess,
  AUTH_TABLE_NAMES,
  AUTH_PLUGIN_TABLE_NAMES,
} from './access'
export type {
  TableAccessInput,
  OperationRule,
  AccessContext,
  AccessUser,
  AccessUserBase,
  SessionUserConfig,
  SessionUserExtraOf,
  SessionUserSource,
} from './access'
export {
  typeid,
  generate as generateTypeId,
  parse as parseTypeId,
  asTypeId,
} from './typeid'
export type { TypeId } from './typeid'
export type {
  DatabaseAdapter,
  DatabaseConnection,
  DatabaseConnectionResult,
} from './database/adapter'
export type { StorageAdapter } from './storage/index'
export type {
  StorageConfigInput,
  BucketConfigInput,
  ResolvedBucket,
} from './storage/buckets'
// StorageFacade is declared+exported inline above.
export type { RealtimeAction } from './realtime/publisher'
export { createRealtimeFacade } from './realtime/facade'
export type {
  RealtimeFacade,
  RealtimeTransport,
  SchemaTable,
} from './realtime/facade'

export { createApiBuilder, defineApi } from './api/builder'
export type { WorkerstackApiBuilder, ApiFactory } from './api/builder'
// Needed to declare shared middleware over the app's context, e.g.
// `os.$context<ApiContext<typeof schema>>().middleware(...)`.
export type { ApiContext } from './api/context'
export type {
  CrudApiRouterFor,
  ExposedApiTables,
  MergeApiRouterTypes,
  UnifiedApiRouter,
} from './api/types'
export type { TableCrudProcedures } from './api/crud-router'
export {
  buildApiRegistry,
  mergeApiRoutersStrict,
  normalizeApiPath,
  normalizeForeignOpenAPISpec,
} from './api/registry'
export { mergeOpenAPISpecs } from './api/openapi'

/**
 * Receiving channels paired with their `jobs.inbound` handler. The manifest
 * already refused a receiving channel without exactly one handler, so a miss
 * here means the definition changed between inspection and start.
 */
function resolveInboundRoutes(
  messaging: MessagingConfig,
  defs: JobsDefs | undefined,
  env: Record<string, unknown>,
): InboundRoute[] {
  const managed = managedConfig(
    env.WORKERSTACK_MESSAGING_CONFIG as string | undefined,
  )
  const routes: InboundRoute[] = []
  for (const [channel, descriptor] of Object.entries(messaging)) {
    if (!isMessagingDescriptor(descriptor) || descriptor.kind !== 'email')
      continue
    if ((descriptor.config as { receive?: boolean }).receive !== true) continue
    const job = Object.entries(defs ?? {}).find(
      ([, def]) => def.kind === 'job' && def.inbound === channel,
    )?.[0]
    if (!job) {
      throw new Error(
        `[workerstack] messaging.${channel} receives mail but no jobs.inbound('${channel}', …) handles it`,
      )
    }
    const { provider, secret, domains } = receivingFor(
      channel,
      descriptor,
      managed,
    )
    routes.push({
      channel,
      provider,
      secret,
      domains,
      job,
    })
  }
  return routes
}
