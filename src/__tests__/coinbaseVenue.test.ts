/**
 * #644 — The Coinbase adapter was built and tested, and nothing ever ran it.
 *
 * These tests run the Coinbase venue adapter's ingest cycle against a stubbed
 * exchange (an injected `fetchImpl`; global fetch throws if anything reaches
 * for it) and the real `upsertPricePoints`, writing into a fake table that
 * enforces the two constraints Postgres does: the (id, timestamp) primary key
 * and the price_point_identity unique index on (network, source, event_id).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const { fakeTable, mocks } = vi.hoisted(() => {
  // Switch the venue on before config.ts first builds its per-network block.
  process.env.COINBASE_ENABLED_TESTNET = 'true'
  process.env.COINBASE_ENABLED_MAINNET = 'true'

  const table: any[] = []
  const COLUMNS = 15
  const query = vi.fn((sql: string, values?: unknown[]) => {
    if (!/^\s*INSERT INTO price_points/i.test(sql) || !values) {
      return Promise.resolve({ rows: [], rowCount: 0 })
    }
    const inserted: { id: string }[] = []
    for (let i = 0; i < values.length / COLUMNS; i++) {
      const base = i * COLUMNS
      const row = {
        id: values[base] as string,
        network: values[base + 1] as string,
        assetA: values[base + 2] as string,
        assetB: values[base + 3] as string,
        pairKey: values[base + 4] as string,
        source: values[base + 5] as string,
        poolId: (values[base + 6] as string | null) ?? null,
        price: values[base + 7],
        baseVolume: values[base + 8],
        counterVolume: values[base + 9],
        ledger: values[base + 10] as number,
        timestamp: new Date(values[base + 11] as string),
        observedAt: new Date(values[base + 12] as string),
        sourceTime: values[base + 13] ? new Date(values[base + 13] as string) : null,
        eventId: values[base + 14] as string | null,
      }
      const pkClash = table.some(r => r.id === row.id && r.timestamp.getTime() === row.timestamp.getTime())
      const uqClash =
        row.eventId != null &&
        table.some(r => r.network === row.network && r.source === row.source && r.eventId === row.eventId)
      if (pkClash || uqClash) continue
      table.push(row)
      inserted.push({ id: row.id })
    }
    return Promise.resolve({ rows: inserted, rowCount: inserted.length })
  })
  return {
    fakeTable: table,
    mocks: {
      query,
      dispatchPriceUpdate: vi.fn().mockResolvedValue(undefined),
      publishPriceUpdate: vi.fn(),
    },
  }
})

vi.mock('pg', () => ({
  Pool: class FakePool {
    query(sql: string, values?: unknown[]) {
      return mocks.query(sql, values)
    }
    connect() {
      return Promise.resolve({
        query: (sql: string, values?: unknown[]) => mocks.query(sql, values),
        release: () => {},
        on: () => {},
      })
    }
    on() {
      return this
    }
  },
}))

vi.mock('@prisma/client', () => ({
  PrismaClient: class FakePrismaClient {},
  Prisma: {
    PrismaClientKnownRequestError: class FakePrismaClientKnownRequestError extends Error {
      code?: string
    },
  },
}))

vi.mock('../webhookDispatcher', () => ({ dispatchPriceUpdate: mocks.dispatchPriceUpdate }))
vi.mock('../events', () => ({ publishPriceUpdate: mocks.publishPriceUpdate }))

import { CoinbaseAdapter } from '../ingest/cex/coinbase'
import {
  coinbaseAdapter,
  _setCoinbaseClient,
  _resetLastPrice,
  coinbaseSymbolFor,
} from '../ingest/venues/coinbase'
import type { WatchedPair } from '../types'

/** Minimal Response-shaped stub. */
function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: () => null },
  } as unknown as Response
}

/** Coinbase lists XLM-USD only; USD-XLM is a 404, as on the real exchange. */
const PRODUCTS: Record<string, unknown> = {
  'XLM-USD': { id: 'XLM-USD', base_currency: 'XLM', quote_currency: 'USD', status: 'online' },
}

let ticker: Record<string, unknown>
let requests: string[]

function stubExchange(url: string): Response {
  requests.push(url)
  const path = url.replace('https://coinbase.test', '')
  const tickerMatch = /^\/products\/([A-Z0-9-]+)\/ticker$/.exec(path)
  if (tickerMatch) {
    return tickerMatch[1] === 'XLM-USD' ? response(200, ticker) : response(404, { message: 'NotFound' })
  }
  const productMatch = /^\/products\/([A-Z0-9-]+)$/.exec(path)
  if (productMatch && PRODUCTS[productMatch[1]]) return response(200, PRODUCTS[productMatch[1]])
  return response(404, { message: 'NotFound' })
}

/** Circle's USDC issuers, as allow-listed in src/ingest/venues/coinbase.ts. */
const CIRCLE_USDC: Record<'testnet' | 'mainnet', string> = {
  testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  mainnet: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
}

/** Configured the same way round as the product: USDC (Coinbase's USD book) per one XLM. */
const XLM_USD: WatchedPair = {
  pairKey: 'USDC/XLM',
  assetA: { code: 'XLM', issuer: null },
  assetB: { code: 'USDC', issuer: CIRCLE_USDC.testnet },
}

/** Configured the other way round: XLM per one USDC. */
function usdXlm(network: 'testnet' | 'mainnet'): WatchedPair {
  return {
    pairKey: 'USDC/XLM',
    assetA: { code: 'USDC', issuer: CIRCLE_USDC[network] },
    assetB: { code: 'XLM', issuer: null },
  }
}

beforeEach(() => {
  fakeTable.splice(0, fakeTable.length)
  vi.clearAllMocks()
  _resetLastPrice()
  requests = []
  // The mid of this book is exactly 0.25 USD per XLM, so 4 XLM per USD.
  ticker = {
    trade_id: 86326522,
    price: '0.2500',
    size: '10',
    bid: '0.2499',
    ask: '0.2501',
    volume: '18234567.12',
    time: '2026-11-20T10:00:00.123456Z',
  }
  // No test may reach the real exchange: anything that falls through to the
  // global fetch fails loudly instead of going out.
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('test attempted a real network call')
  }))
  _setCoinbaseClient(
    new CoinbaseAdapter({
      baseUrl: 'https://coinbase.test',
      fetchImpl: async (url) => stubExchange(url),
      sleep: async () => {},
      maxRetries: 0,
    }),
  )
})

afterAll(() => {
  _setCoinbaseClient(null)
  vi.unstubAllGlobals()
  delete process.env.COINBASE_ENABLED_TESTNET
  delete process.env.COINBASE_ENABLED_MAINNET
})

describe('Coinbase venue cycle against a stubbed exchange (#644)', () => {
  it('writes one coinbase_cex row with zero volume, priced as assetB per assetA', async () => {
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')

    expect(fakeTable).toHaveLength(1)
    const row = fakeTable[0]
    expect(row.source).toBe('coinbase_cex')
    expect(row.network).toBe('testnet')
    expect(row.assetA).toBe('XLM')
    expect(row.assetB).toBe('USDC')
    expect(row.price).toBe(0.25)
    // The ticker said 18,234,567 XLM traded in 24h; none of it is this row's.
    expect(row.baseVolume).toBe(0)
    expect(row.counterVolume).toBe(0)
    expect(row.poolId).toBe('coinbase:XLM-USD')
    expect(row.sourceTime.toISOString()).toBe('2026-11-20T10:00:00.123Z')
    expect(row.eventId).toMatch(/^coinbase-XLM-USD-[0-9a-f]{64}$/)

    expect(requests.every(url => url.startsWith('https://coinbase.test/'))).toBe(true)
    expect(requests).toContain('https://coinbase.test/products/XLM-USD/ticker')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('requests the listed product and inverts it when the pair is configured the other way round', async () => {
    await coinbaseAdapter.ingestPair(usdXlm('mainnet'), 'mainnet')

    // USD-XLM is not listed; the listed XLM-USD is what gets read.
    expect(requests).toEqual([
      'https://coinbase.test/products/USD-XLM',
      'https://coinbase.test/products/XLM-USD',
      'https://coinbase.test/products/XLM-USD/ticker',
    ])
    expect(fakeTable).toHaveLength(1)
    const row = fakeTable[0]
    expect(row.source).toBe('coinbase_cex')
    expect(row.network).toBe('mainnet')
    expect(row.assetA).toBe('USDC')
    expect(row.assetB).toBe('XLM')
    // 1 / 0.25: XLM per one USD.
    expect(row.price).toBe(4)
    expect(row.baseVolume).toBe(0)
    expect(row.counterVolume).toBe(0)
    expect(row.poolId).toBe('coinbase:XLM-USD')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('remembers the resolved product instead of looking it up every cycle', async () => {
    await coinbaseAdapter.ingestPair(usdXlm('testnet'), 'testnet')
    requests = []
    ticker = { ...ticker, time: '2026-11-20T10:00:05.000000Z' }
    await coinbaseAdapter.ingestPair(usdXlm('testnet'), 'testnet')

    expect(requests).toEqual(['https://coinbase.test/products/XLM-USD/ticker'])
  })

  it('does not store an unchanged quote twice', async () => {
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')

    const insertCalls = mocks.query.mock.calls.filter(([sql]) => /^\s*INSERT INTO price_points/i.test(sql))
    expect(insertCalls).toHaveLength(3)
    expect(fakeTable).toHaveLength(1)
  })

  it('stores the quote again once it changes', async () => {
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')

    // A new trade: the exchange's last-trade time moves, the mid does not.
    ticker = { ...ticker, trade_id: 86326523, time: '2026-11-20T10:00:07.000000Z' }
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')
    expect(fakeTable).toHaveLength(2)

    // The book moves.
    ticker = { ...ticker, bid: '0.2501', ask: '0.2503' }
    await coinbaseAdapter.ingestPair(XLM_USD, 'testnet')
    expect(fakeTable).toHaveLength(3)
    expect(fakeTable[2].price).toBe(0.2502)
  })

  it('writes nothing when the exchange lists the pair in neither orientation', async () => {
    // EURC is not on the allow-list either, so this pair stops before the
    // exchange is asked; the allow-list cases below cover that rule directly.
    const pair: WatchedPair = {
      pairKey: 'EURC/XLM',
      assetA: { code: 'EURC', issuer: null },
      assetB: { code: 'XLM', issuer: null },
    }
    await coinbaseAdapter.ingestPair(pair, 'testnet')

    expect(fakeTable).toHaveLength(0)
    expect(mocks.query).not.toHaveBeenCalled()
  })
})

describe('Coinbase prices only allow-listed assets, by code and issuer (#644)', () => {
  it('never prices a USDC issued by anyone other than Circle', async () => {
    const lookalike: WatchedPair = {
      pairKey: 'USDC/XLM',
      assetA: { code: 'XLM', issuer: null },
      assetB: { code: 'USDC', issuer: 'GCZJM35NKGVK47BB4SPBDV25477PZYIYPVVG453LPYFNXLS3FGHDXOCM' },
    }
    await coinbaseAdapter.ingestPair(lookalike, 'testnet')

    expect(requests).toHaveLength(0)
    expect(fakeTable).toHaveLength(0)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it("does not take one network's USDC issuer on the other network", async () => {
    await coinbaseAdapter.ingestPair(usdXlm('mainnet'), 'testnet')

    expect(requests).toHaveLength(0)
    expect(fakeTable).toHaveLength(0)
  })

  it('maps only native XLM and Circle USDC, per network', () => {
    expect(coinbaseSymbolFor({ code: 'XLM', issuer: null }, 'mainnet')).toBe('XLM')
    expect(coinbaseSymbolFor({ code: 'USDC', issuer: CIRCLE_USDC.mainnet }, 'mainnet')).toBe('USD')
    expect(coinbaseSymbolFor({ code: 'USDC', issuer: CIRCLE_USDC.testnet }, 'testnet')).toBe('USD')
    expect(coinbaseSymbolFor({ code: 'XLM', issuer: CIRCLE_USDC.mainnet }, 'mainnet')).toBeNull()
    expect(coinbaseSymbolFor({ code: 'BTC', issuer: CIRCLE_USDC.mainnet }, 'mainnet')).toBeNull()
    expect(coinbaseSymbolFor({ code: 'USD', issuer: null }, 'mainnet')).toBeNull()
  })
})
