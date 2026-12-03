import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

import { isWorkerstackBackend } from './backend'
import { BACKEND_INTERNALS } from './backend-internals'
import {
  blueprintFromManifest,
  parseBlueprintYaml,
  parseWorkerBlueprintYaml,
  serializeBlueprint,
  WORKER_PACKAGE_ENTRIES,
  type WorkerBlueprint,
  type WorkerRender,
  type WorkerSettings,
} from './blueprint'
import {
  assertNoDroppedDurableObjects,
  type DurableObjectEntry,
} from './durable-objects'
import { createEnvProbeSources } from './env-probe'
import { assertManifestMatchesBlueprint } from './hosted-contract'
import { parseManifest } from './manifest'
import { diffManifests } from './manifest-diff'

export type GenerateBlueprintOptions = {
  directory: string
  entry?: string
  output?: string
  check?: boolean
  hostedCheck?: boolean
  /** UTC date, the latest a new compatibilityDate can be; tests pin it. */
  today?: string
}

export type GenerateBlueprintResult = {
  path: string
  blueprint: WorkerBlueprint
  source: string
  changed: boolean
}

export class BlueprintCheckError extends Error {
  constructor() {
    super(
      'workerstack.blueprint.yaml is missing or stale; run `workerstack blueprint`',
    )
    this.name = 'BlueprintCheckError'
  }
}

type AppPackage = {
  scripts?: Record<string, unknown>
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
  workerstack?: { entry?: unknown }
}

function requireRelativePath(value: string, label: string): string {
  const normalized = value.replaceAll('\\', '/')
  if (
    !normalized ||
    isAbsolute(normalized) ||
    normalized.split('/').some((part) => !part || part === '..')
  ) {
    throw new Error(
      `[workerstack] ${label} must be a relative path without traversal`,
    )
  }
  return normalized
}

function resolveWithin(root: string, value: string, label: string): string {
  const path = resolve(root, requireRelativePath(value, label))
  const pathFromRoot = relative(root, path)
  if (
    pathFromRoot === '..' ||
    pathFromRoot.startsWith('../') ||
    isAbsolute(pathFromRoot)
  ) {
    throw new Error(
      `[workerstack] ${label} must stay within the application directory`,
    )
  }
  return path
}

function normalizeProjectPath(
  root: string,
  value: string,
  label: string,
): string {
  if (!isAbsolute(value)) return requireRelativePath(value, label)
  const pathFromRoot = relative(root, resolve(value)) || '.'
  return requireRelativePath(pathFromRoot, label)
}

function requireScript(
  pkg: AppPackage,
  name: 'build',
  required: boolean,
): boolean {
  const value = pkg.scripts?.[name]
  if (typeof value === 'string' && value.trim()) return true
  if (required)
    throw new Error(
      `[workerstack] package.json requires a non-empty "${name}" script`,
    )
  return false
}

async function readText(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(() => undefined)
}

/**
 * Worker settings survive regeneration: the committed blueprint wins, then an
 * old wrangler.json (apps from beta.1 and beta.2), then the defaults.
 */
async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

/** The nearest node_modules/<name> above `from`, as Node resolves a package. */
async function installedPackage(
  from: string,
  name: string,
): Promise<string | undefined> {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    // A linked package keeps its own dependencies next to its real directory.
    if (await exists(join(candidate, 'package.json')))
      return realpath(candidate)
    if (dirname(dir) === dir) return undefined
  }
}

/**
 * The build date of the workerd that `workerstack dev` runs: the one the app's
 * Cloudflare Vite plugin reaches through miniflare, which can be older than a
 * workerd installed for wrangler. workerd refuses to start a Worker whose
 * compatibility date is newer than it supports, and miniflare 5 no longer
 * lowers the date. Undefined when the plugin is not installed.
 */
async function localRuntimeDate(
  directory: string,
): Promise<string | undefined> {
  let from: string | undefined = directory
  for (const name of ['@cloudflare/vite-plugin', 'miniflare', 'workerd']) {
    from = await installedPackage(from, name)
    if (!from) return undefined
  }
  let version: unknown
  try {
    version = (
      JSON.parse((await readText(join(from, 'package.json'))) ?? 'null') as {
        version?: unknown
      } | null
    )?.version
  } catch {}
  // workerd is versioned 1.YYYYMMDD.N.
  const match =
    typeof version === 'string'
      ? /^\d+\.(\d{4})(\d{2})(\d{2})\.\d+/.exec(version)
      : null
  if (!match) return undefined
  const date = `${match[1]}-${match[2]}-${match[3]}`
  return Number.isNaN(Date.parse(date)) ? undefined : date
}

async function workerSettings(
  directory: string,
  existing: string | undefined,
  defaultDate: string,
  hasStart: boolean,
): Promise<WorkerSettings> {
  let fromBlueprint: Partial<WorkerSettings> = {}
  try {
    const raw = parse(existing ?? '') as {
      application?: { worker?: Partial<WorkerSettings> }
    } | null
    fromBlueprint = raw?.application?.worker ?? {}
  } catch {}
  let fromWrangler: Partial<WorkerSettings> = {}
  try {
    const raw = JSON.parse(
      (await readText(join(directory, 'wrangler.json'))) ?? 'null',
    ) as {
      main?: string
      compatibility_date?: string
      assets?: { directory?: string }
    } | null
    fromWrangler = {
      main: raw?.main,
      compatibilityDate: raw?.compatibility_date,
      assets: raw?.assets?.directory,
    }
  } catch {}
  const pick = (key: keyof WorkerSettings, fallback: string) => {
    const value = fromBlueprint[key] ?? fromWrangler[key]
    return typeof value === 'string' && value ? value : fallback
  }
  const render: WorkerRender =
    fromBlueprint.render === 'ssr' || fromBlueprint.render === 'spa'
      ? fromBlueprint.render
      : hasStart
        ? 'ssr'
        : 'spa'
  // An old wrangler.json names src/worker.ts; keep it only while it exists.
  if (
    fromWrangler.main &&
    !(WORKER_PACKAGE_ENTRIES as readonly string[]).includes(
      fromWrangler.main,
    ) &&
    !(await exists(join(directory, fromWrangler.main)))
  ) {
    fromWrangler.main = undefined
  }
  const defaultMain = (await exists(join(directory, 'src/server.ts')))
    ? 'src/server.ts'
    : render === 'ssr'
      ? 'workerstack/start/server-entry'
      : 'workerstack/workers/entry'
  return {
    render,
    main: pick('main', defaultMain),
    compatibilityDate: pick('compatibilityDate', defaultDate),
    assets: pick('assets', 'dist/client'),
  }
}

function committedDurableObjects(
  existing: string | undefined,
): DurableObjectEntry[] | undefined {
  if (!existing) return undefined
  try {
    const blueprint = parseBlueprintYaml(existing)
    return blueprint.version === 2
      ? blueprint.application.worker.durableObjects
      : undefined
  } catch {
    return undefined
  }
}

async function packageVersion(): Promise<string> {
  const pkg = (await Bun.file(
    new URL('../package.json', import.meta.url),
  ).json()) as { version: string }
  return pkg.version
}

export async function generateBlueprint(
  options: GenerateBlueprintOptions,
): Promise<GenerateBlueprintResult> {
  const directory = await realpath(resolve(options.directory))
  const packagePath = join(directory, 'package.json')
  const pkg = JSON.parse(await readFile(packagePath, 'utf8')) as AppPackage
  const allDependencies = { ...pkg.dependencies, ...pkg.devDependencies }
  let framework: 'tanstack-start' | 'solid' | 'bun-ssr' = 'bun-ssr'
  if (typeof allDependencies['@tanstack/react-start'] === 'string') {
    framework = 'tanstack-start'
  } else if (
    typeof allDependencies['solid-js'] === 'string' ||
    typeof allDependencies['@solidjs/web'] === 'string'
  ) {
    framework = 'solid'
  }
  requireScript(pkg, 'build', true)

  const configuredEntry = pkg.workerstack?.entry
  const entry = requireRelativePath(
    options.entry ??
      (typeof configuredEntry === 'string'
        ? configuredEntry
        : 'src/workerstack.ts'),
    'entry',
  )
  const entryPath = resolveWithin(directory, entry, 'entry')
  if (!(await Bun.file(entryPath).exists())) {
    throw new Error(`[workerstack] entry does not exist: ${entry}`)
  }
  const output = requireRelativePath(
    options.output ?? 'workerstack.blueprint.yaml',
    'output',
  )
  const outputPath = resolveWithin(directory, output, 'output')

  const module = (await import(
    `${pathToFileURL(entryPath).href}?blueprint=${Date.now()}`
  )) as { backend?: unknown }
  const backend = module.backend
  if (!isWorkerstackBackend(backend)) {
    throw new Error(`[workerstack] ${entry} must export backend`)
  }
  if (options.hostedCheck) {
    const file = Bun.file(outputPath)
    if (!(await file.exists())) {
      throw new Error(
        `[workerstack] hosted blueprint does not exist: ${output}`,
      )
    }
    const source = await file.text()
    const manifest = parseManifest(backend.inspect({ env: process.env }))
    assertManifestMatchesBlueprint(manifest, source)
    return {
      path: outputPath,
      blueprint: parseWorkerBlueprintYaml(source),
      source,
      changed: false,
    }
  }
  const probeSources = createEnvProbeSources(
    backend[BACKEND_INTERNALS].envSchema,
    process.env as Record<string, string | undefined>,
  )
  const firstManifest = parseManifest(backend.inspect({ env: probeSources[0] }))
  const secondManifest = parseManifest(
    backend.inspect({ env: probeSources[1] }),
  )
  const differences = diffManifests(firstManifest, secondManifest)
  if (differences.length > 0) {
    throw new Error(
      '[workerstack] environment-dependent blueprint shape:\n' +
        differences.map(({ kind, path }) => `  - ${kind}: ${path}`).join('\n'),
    )
  }
  const manifest = firstManifest
  const migrationsDirectory = normalizeProjectPath(
    directory,
    manifest.database.migrationsDirectory,
    'migrationsDirectory',
  )
  const migrationJournal = join(
    resolveWithin(directory, migrationsDirectory, 'migrationsDirectory'),
    'meta',
    '_journal.json',
  )
  const migrationMode = (await Bun.file(migrationJournal).exists())
    ? 'migrations'
    : 'push'
  const existing = await readText(outputPath)
  // A new blueprint is dated by the local runtime, so the first
  // `workerstack dev` can start it; Cloudflare accepts any date up to today.
  const today = options.today ?? new Date().toISOString().slice(0, 10)
  const runtimeDate = await localRuntimeDate(directory)
  const blueprint = blueprintFromManifest({
    manifest: {
      ...manifest,
      database: { ...manifest.database, migrationsDirectory },
    },
    generatorVersion: await packageVersion(),
    entry,
    migrationMode,
    framework,
    worker: await workerSettings(
      directory,
      existing,
      runtimeDate && runtimeDate < today ? runtimeDate : today,
      typeof allDependencies['@tanstack/react-start'] === 'string',
    ),
  })
  // A class the committed blueprint declares must not vanish: its objects and
  // data outlive the line, and Cloudflare refuses the deploy.
  assertNoDroppedDurableObjects(
    committedDurableObjects(existing),
    blueprint.application.worker.durableObjects,
  )
  const source = serializeBlueprint(blueprint)
  if (options.check) {
    if (existing !== source) throw new BlueprintCheckError()
    return { path: outputPath, blueprint, source, changed: false }
  }
  if (existing === source)
    return { path: outputPath, blueprint, source, changed: false }
  await mkdir(dirname(outputPath), { recursive: true })
  const temporary = `${outputPath}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, source, { mode: 0o600 })
    await rename(temporary, outputPath)
  } finally {
    await rm(temporary, { force: true })
  }
  return { path: outputPath, blueprint, source, changed: true }
}
