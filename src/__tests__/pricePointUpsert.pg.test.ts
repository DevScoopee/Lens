import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { pgPool, prisma, upsertPricePoints, type PricePointWrite } from '../db'

/**
 * Runs the real `upsertPricePoints` INSERT ... ON CONFLICT DO NOTHING RETURNING id
 * SQL against a real, migrated Postgres database (#716).
 *
 * Opt-in, like poolSnapshotRetention.pg.test.ts: set LENS_DB_TESTS=1 and point
 * DATABASE_URL at a THROWAWAY database. CI runs this in the "Migration drift &
 * deploy" job against the freshly migrated Postgres service. Without the flag
 * the suite is skipped, so `npm test` never touches a database.
 */
const runDbTests = process.env.LENS_DB_TESTS === '1'

const PAIR = 'UPSERTPGTEST/USDC'
const NETWORK = 'testnet'

function makePoint(overrides: Partial<PricePointWrite> = {}): PricePointWrite {
  const now = new Date()
  return {
    assetA: 'UPSERTPGTEST',
    assetB: 'USDC',
    pairKey: PAIR,
    source: 'SDEX',
    price: 0.25,
    baseVolume: 100,
    counterVolume: 25,
    ledger: 64700001,
    observedAt: now,
    sourceTime: null,
    timestamp: now,
    eventId: 'pg-evt-1',
    ...overrides,
  }
}

async function clearFixtures(): Promise<void> {
  await pgPool.query('DELETE FROM price_points WHERE pair_key = $1', [PAIR])
  await pgPool.query('DELETE FROM quarantined_price_points WHERE pair_key = $1', [PAIR])
}

async function countRows(network = NETWORK): Promise<number> {
  const { rows } = await pgPool.query<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM price_points WHERE pair_key = $1 AND network = $2',
    [PAIR, network]
  )
  return rows[0].n
}

describe.skipIf(!runDbTests)('upsertPricePoints against Postgres', () => {
  beforeAll(clearFixtures)
  beforeEach(clearFixtures)

  afterAll(async () => {
    await clearFixtures()
    await prisma.$disconnect()
    await pgPool.end()
  })

  it('inserts a batch once and reports exact inserted vs duplicate on replay', async () => {
    const now = new Date()
    const batch: PricePointWrite[] = [
      makePoint({ eventId: 'pg-natural-1', timestamp: now, observedAt: now }),
      makePoint({
        source: 'aquarius_amm',
        poolId: 'pool-pg-1',
        eventId: undefined,
        observedAt: now,
        timestamp: undefined,
      }),
      makePoint({
        source: 'AMM',
        poolId: 'pool-pg-2',
        eventId: undefined,
        observedAt: undefined,
        timestamp: undefined,
      }),
    ]

    const first = await upsertPricePoints(batch, NETWORK)
    expect(first.inserted).toHaveLength(3)
    expect(first.duplicate).toHaveLength(0)
    expect(first.quarantined).toHaveLength(0)
    expect(await countRows()).toBe(3)

    // Replay the exact same batch (fresh Date instances): all three collide on
    // (network, source, event_id) and come back in `duplicate`.
    const replayBatch = batch.map(p => ({
      ...p,
      observedAt: p.observedAt ? new Date(p.observedAt.getTime()) : undefined,
      timestamp: p.timestamp ? new Date(p.timestamp.getTime()) : undefined,
    }))
    const replay = await upsertPricePoints(replayBatch, NETWORK)
    expect(replay.inserted).toHaveLength(0)
    expect(replay.duplicate).toHaveLength(3)
    expect(await countRows()).toBe(3)
  })

  it('separates inserted and duplicate rows within a mixed batch', async () => {
    const now = new Date()
    const first = await upsertPricePoints(
      [makePoint({ eventId: 'pg-mix-1', timestamp: now, observedAt: now })],
      NETWORK,
    )
    expect(first.inserted).toHaveLength(1)

    const second = await upsertPricePoints(
      [
        makePoint({ eventId: 'pg-mix-1', timestamp: now, observedAt: now }),
        makePoint({ eventId: 'pg-mix-2', timestamp: now, observedAt: now }),
      ],
      NETWORK,
    )
    expect(second.inserted.map(p => p.eventId)).toEqual(['pg-mix-2'])
    expect(second.duplicate.map(p => p.eventId)).toEqual(['pg-mix-1'])
    expect(await countRows()).toBe(2)
  })

  it('isolates the unique identity constraint by network', async () => {
    const p = makePoint({ eventId: 'pg-shared-evt' })
    expect((await upsertPricePoints([p], 'testnet')).inserted).toHaveLength(1)
    expect((await upsertPricePoints([p], 'mainnet')).inserted).toHaveLength(1)
    expect(await countRows('testnet')).toBe(1)
    expect(await countRows('mainnet')).toBe(1)
  })
})
