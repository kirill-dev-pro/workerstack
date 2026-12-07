import { expect, test } from 'bun:test'

import { libsql } from './libsql'

// A Worker isolate shares one client between requests. A statement libsql held
// back behind another request's would wait on that request's I/O, and workerd
// cancels such a request as hung, so the client must not hold any back.
test('the client sends every statement at once, past libsql’s default limit of 20', async () => {
  const expected = 25
  let arrived = 0
  let releaseAll: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => (releaseAll = resolve))
  const answer = {
    baton: null,
    base_url: null,
    results: [
      {
        type: 'ok',
        response: {
          type: 'execute',
          result: {
            cols: [],
            rows: [],
            affected_row_count: 0,
            last_insert_rowid: null,
          },
        },
      },
      { type: 'ok', response: { type: 'close' } },
    ],
  }
  // Answers only once every statement has arrived: a client that queues some
  // behind the others never gets there.
  const server = Bun.serve({
    port: 0,
    async fetch() {
      arrived++
      if (arrived === expected) releaseAll()
      await allArrived
      return Response.json(answer)
    },
  })
  try {
    const { db, close } = await libsql().connect(
      {},
      { url: `http://127.0.0.1:${server.port}` },
    )
    const client = (
      db as unknown as { $client: { execute(sql: string): Promise<unknown> } }
    ).$client
    const statements = Array.from({ length: expected }, () =>
      client.execute('select 1'),
    )
    const settled = await Promise.race([
      Promise.all(statements).then(() => 'all answered'),
      new Promise((resolve) =>
        setTimeout(() => resolve(`only ${arrived} arrived`), 3000),
      ),
    ])
    expect(settled).toBe('all answered')
    await close?.()
  } finally {
    server.stop(true)
  }
})
