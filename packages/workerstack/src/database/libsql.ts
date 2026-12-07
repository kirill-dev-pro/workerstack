import { drizzle } from 'drizzle-orm/libsql'
import { migrate } from 'drizzle-orm/libsql/migrator'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DatabaseAdapter } from './adapter'

export function libsql(): DatabaseAdapter {
  return {
    driver: 'libsql',
    async connect(schema, connection) {
      // One client serves every request of a Worker isolate. libsql queues
      // statements past `concurrency` (20 by default) until another caller's
      // finish, and a request whose statement waits on another request's I/O
      // has nothing of its own pending: workerd cancels it as hung ("Your
      // Worker's code had hung"). Workers limit connections per request
      // themselves, so the client sends every statement at once.
      const db = drizzle({
        connection: { ...connection, concurrency: Number.POSITIVE_INFINITY },
        schema,
      })
      return { db: db as never, close: () => db.$client.close() }
    },
    async migrate(db, migrationsFolder) {
      await migrate(db as never, { migrationsFolder })
    },
    testing: {
      async createTarget({ mode }) {
        if (mode === 'memory') {
          return {
            connection: { url: ':memory:' },
            async [Symbol.asyncDispose]() {},
          }
        }
        const directory = await mkdtemp(join(tmpdir(), 'workerstack-test-'))
        let closed = false
        return {
          connection: { url: `file:${join(directory, 'database.db')}` },
          async [Symbol.asyncDispose]() {
            if (closed) return
            closed = true
            await rm(directory, { recursive: true, force: true })
          },
        }
      },
    },
  }
}
