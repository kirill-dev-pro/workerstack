import type { DurableObjectsConfig } from './durable-objects'
import type { EnvConfigInput } from './env'
import type { InspectedDefinition } from './inspect'
import type { TickResult } from './jobs'
import type { RuntimeOverrides } from './runtime'
import type { SecurityHeadersInput } from './security-headers'

export const BACKEND_INTERNALS: unique symbol = Symbol.for(
  'workerstack.backend-internals',
)

export type RuntimeJobFailure = {
  id: string
  name: string
  attempts: number
  lastError: string | null
}

export type RuntimeTestJob = {
  id: string
  name: string
  kind: 'job' | 'cron'
  status: 'pending' | 'running' | 'succeeded' | 'failed'
  attempts: number
  runAt: number
  dedupeKey: string | null
  lastError: string | null
}

export type RuntimeTestingHandle = {
  /** Accept a delivery as if the host had signed it. */
  receive(payload: unknown): Promise<{ id: string; duplicate: boolean }>
  tick(now: number): Promise<TickResult>
  inspect(now: number): Promise<{
    runnable: number
    failed: RuntimeJobFailure[]
    jobs: RuntimeTestJob[]
  }>
}

export type BackendInternals<TApp> = {
  readonly envSchema: EnvConfigInput | undefined
  /** `workerstack({ durableObjects })`: the Worker exports these classes. */
  readonly durableObjects: DurableObjectsConfig | undefined
  /** `workerstack({ securityHeaders })`: read by the Worker entry and the build. */
  readonly securityHeaders: SecurityHeadersInput
  inspect(source: Record<string, string | undefined>): InspectedDefinition
  start(
    source: Record<string, string | undefined>,
    overrides?: RuntimeOverrides,
    inspected?: InspectedDefinition,
  ): Promise<TApp>
}
