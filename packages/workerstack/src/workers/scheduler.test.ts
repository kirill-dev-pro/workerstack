import { expect, test } from 'bun:test'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as v from 'valibot'

import type { WorkerEnv } from './types'

import { libsql } from '../database/libsql'
import { workerstack } from '../index'
import { provision } from '../provision-schema'
import { createFakeNamespace, createFakeState } from '../testing/workers-fakes'
import { appFor } from './app'
import { createSchedulerClass } from './scheduler'

const notes = sqliteTable('notes', { id: text('id').primaryKey() })

async function setup() {
  // A file database: the Worker app and the scheduler app are two clients.
  const dir = await mkdtemp(join(tmpdir(), 'workerstack-scheduler-'))
  const ran: string[] = []
  const backend = workerstack({
    schema: { notes },
    database: { adapter: libsql() },
    jobs: (j) =>
      j.define({
        work: j.job({ handler: async () => void ran.push('work') }),
        beat: j.cron({
          schedule: '0 0 1 1 *',
          handler: async () => void ran.push('beat'),
        }),
      }),
  })
  const Scheduler = createSchedulerClass(backend)
  const env: WorkerEnv = { DATABASE_URL: `file:${join(dir, 'db.sqlite')}` }
  const SCHEDULER = createFakeNamespace((state) => new Scheduler(state, env))
  env.SCHEDULER = SCHEDULER
  const app = await appFor(backend, env, 'fetch')
  await provision(app as never, { force: true })
  return {
    ran,
    app: app as unknown as {
      jobs: { enqueue(name: string): Promise<unknown> }
    },
    scheduler: () => SCHEDULER.instance('main'),
    alarmAt: () => SCHEDULER.state('main').alarmAt(),
    fire: async () => {
      await SCHEDULER.state('main').storage.deleteAlarm()
      await SCHEDULER.instance('main').alarm()
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

const notify = (runAt: number) =>
  new Request('https://scheduler/notify', {
    method: 'POST',
    body: JSON.stringify({ runAt }),
  })

test('enqueue notifies the scheduler, and its alarm runs the job', async () => {
  const s = await setup()
  try {
    const before = Date.now()
    await s.app.jobs.enqueue('work')
    expect(s.alarmAt()).toBeGreaterThanOrEqual(before)
    expect(s.alarmAt()).toBeLessThanOrEqual(Date.now())
    await s.scheduler().alarm()
    expect(s.ran).toEqual(['work'])
    // Next alarm: the yearly cron is beyond the safety window, so the cap.
    expect(s.alarmAt()).toBeGreaterThan(Date.now() + 3_500_000)
  } finally {
    await s.cleanup()
  }
})

test('a notify alarm that finds nothing retries once after a second', async () => {
  const s = await setup()
  try {
    await s.scheduler().fetch(notify(Date.now()))
    const before = Date.now()
    await s.scheduler().alarm()
    expect(s.alarmAt()).toBeGreaterThanOrEqual(before + 1_000)
    expect(s.alarmAt()).toBeLessThan(before + 5_000)
    // Simulate the retry alarm firing: the fake never clears it by itself.
    await s.fire()
    expect(s.alarmAt()).toBeGreaterThan(Date.now() + 3_500_000)
  } finally {
    await s.cleanup()
  }
})

test('a later notify never pushes an earlier alarm back', async () => {
  const s = await setup()
  try {
    const now = Date.now()
    await s.scheduler().fetch(notify(now + 10_000))
    await s.scheduler().fetch(notify(now + 60_000))
    expect(s.alarmAt()).toBe(now + 10_000)
  } finally {
    await s.cleanup()
  }
})

/** A job that holds until released, to keep an alarm busy. */
async function setupSlow() {
  const dir = await mkdtemp(join(tmpdir(), 'workerstack-scheduler-'))
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const backend = workerstack({
    schema: { notes },
    database: { adapter: libsql() },
    jobs: (j) =>
      j.define({
        slow: j.job({
          input: v.object({ name: v.string() }),
          concurrency: 4,
          handler: async ({ name }) => {
            started.push(name)
            await new Promise<void>((resolve) => gates.set(name, resolve))
          },
        }),
      }),
  })
  const Scheduler = createSchedulerClass(backend)
  const env: WorkerEnv = { DATABASE_URL: `file:${join(dir, 'db.sqlite')}` }
  const SCHEDULER = createFakeNamespace((state) => new Scheduler(state, env))
  env.SCHEDULER = SCHEDULER
  const app = await appFor(backend, env, 'fetch')
  await provision(app as never, { force: true })
  const until = async (check: () => boolean, ms = 5_000) => {
    const deadline = Date.now() + ms
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out waiting')
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  return {
    started,
    release: (name: string) => gates.get(name)?.(),
    until,
    app: app as unknown as {
      jobs: {
        enqueue(
          name: string,
          input: unknown,
          opts?: { delay?: number },
        ): Promise<unknown>
      }
    },
    scheduler: () => SCHEDULER.instance('main'),
    alarmAt: () => SCHEDULER.state('main').alarmAt(),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test('a job enqueued while another runs starts without waiting for it', async () => {
  const s = await setupSlow()
  try {
    await s.app.jobs.enqueue('slow', { name: 'a' })
    const alarm = s.scheduler().alarm()
    await s.until(() => s.started.includes('a'))
    // The alarm is busy with `a`; this enqueue notifies the same object.
    await s.app.jobs.enqueue('slow', { name: 'b' })
    await s.until(() => s.started.includes('b'))
    s.release('a')
    s.release('b')
    await alarm
  } finally {
    await s.cleanup()
  }
})

test('a delayed job comes due while another runs and starts on time', async () => {
  const s = await setupSlow()
  try {
    await s.app.jobs.enqueue('slow', { name: 'a' })
    const alarm = s.scheduler().alarm()
    await s.until(() => s.started.includes('a'))
    await s.app.jobs.enqueue('slow', { name: 'later' }, { delay: 1_200 })
    await s.until(() => s.started.includes('later'))
    s.release('a')
    s.release('later')
    await alarm
    // Everything finished: the next alarm is the safety tick.
    expect(s.alarmAt()).toBeGreaterThan(Date.now() + 3_500_000)
  } finally {
    await s.cleanup()
  }
})

const ensure = (runAt: number) =>
  new Request('https://scheduler/notify', {
    method: 'POST',
    body: JSON.stringify({ runAt, ensure: true }),
  })

test('an ensure notify leaves an armed alarm where it is', async () => {
  const s = await setup()
  try {
    const now = Date.now()
    await s.scheduler().fetch(notify(now + 60_000))
    await s.scheduler().fetch(ensure(now))
    expect(s.alarmAt()).toBe(now + 60_000)
  } finally {
    await s.cleanup()
  }
})

test('an ensure notify arms a dead chain without a retry alarm', async () => {
  const s = await setup()
  try {
    const now = Date.now()
    await s.scheduler().fetch(ensure(now))
    expect(s.alarmAt()).toBe(now)
    await s.fire()
    // Nothing due and no enqueue to wait for: straight to the next cron or cap.
    expect(s.alarmAt()).toBeGreaterThan(Date.now() + 3_500_000)
  } finally {
    await s.cleanup()
  }
})

test('an enqueue from a job reaches the instance whose alarm runs, not the one that built the app', async () => {
  // Cloudflare can start a new instance of the Scheduler in an isolate that
  // already built the scheduler app; the first instance's storage is then
  // another object's, and touching it throws in workerd.
  const dir = await mkdtemp(join(tmpdir(), 'workerstack-scheduler-'))
  const ran: string[] = []
  const backend = workerstack({
    schema: { notes },
    database: { adapter: libsql() },
    jobs: (j) =>
      j.define({
        chain: j.job({
          handler: async (_input, ctx) => {
            ran.push('chain')
            await ctx.jobs.enqueue('work', undefined)
          },
        }),
        work: j.job({ handler: async () => void ran.push('work') }),
      }),
  })
  try {
    const Scheduler = createSchedulerClass(backend)
    const env: WorkerEnv = { DATABASE_URL: `file:${join(dir, 'db.sqlite')}` }
    const SCHEDULER = createFakeNamespace((state) => new Scheduler(state, env))
    env.SCHEDULER = SCHEDULER
    const app = (await appFor(backend, env, 'fetch')) as unknown as {
      jobs: { enqueue(name: string, input: unknown): Promise<unknown> }
    }
    await provision(app as never, { force: true })

    // The first instance builds the scheduler app and goes away.
    const first = createFakeState()
    await new Scheduler(first, env).alarm()
    const firstAlarm = first.alarmAt()

    // The instance that runs now ('main' in the namespace) gets the work.
    await app.jobs.enqueue('chain', undefined)
    await SCHEDULER.state('main').storage.deleteAlarm()
    await SCHEDULER.instance('main').alarm()

    expect(ran).toEqual(['chain', 'work'])
    expect(first.alarmAt()).toBe(firstAlarm)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
