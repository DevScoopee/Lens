import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * #775 — Price alerts are checked against the pair's aggregate price, not venue by venue.
 *
 * These tests drive `evaluateAlertsOnce` in `src/alerts/evaluator.ts` with a
 * faithful in-memory simulation of the Postgres rows:
 * - `alert_price_states` (last non-stale price per `(network, pairKey)`)
 * - per-webhook `armed` / `lastFiredAt` state, updated with conditional
 *   `updateMany` semantics so gradual climbs through the dead band still fire
 *   once, multi-instance races cannot double-deliver, stale aggregates are
 *   skipped, cool-downs start only on successful delivery, and two pairs with
 *   the same codes and different issuers never cross-fire one webhook.
 */

const ISSUER_A = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const ISSUER_B = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'

const mocks = vi.hoisted(() => ({
  prisma: {
    webhook: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
    alertPriceState: {
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    webhookDeliveryFailure: {
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  getAggregatedPrice: vi.fn(),
  getActivePairs: vi.fn(),
}))

vi.mock('../db', () => ({ prisma: mocks.prisma }))

// Pinned so the dead band / cool-down assertions do not depend on whatever
// happens to be in the developer's .env.
vi.mock('../config', () => ({
  activeNetwork: 'testnet',
  config: {
    alerts: { evaluationIntervalMs: 15_000, deadBandBps: 10, cooldownSeconds: 300 },
  },
}))

vi.mock('../pairsRegistry', () => ({
  getActivePairs: mocks.getActivePairs,
}))

vi.mock('../aggregator/vwap', () => ({
  getAggregatedPrice: mocks.getAggregatedPrice,
}))

import { crossesThreshold } from '../alerts/threshold'
import { DELIVERY_RETRY_BACKOFF_MS, evaluateAlertsOnce, flushAlertDeliveries, startAlertEvaluator, stopAlertEvaluator } from '../alerts/evaluator'

const TESTNET_URL = 'https://testnet.example.com/webhook'
const MAINNET_URL = 'https://mainnet.example.com/webhook'

const DEFAULT_PAIRS = [
  {
    pairKey: 'XLM-USD',
    assetA: { code: 'XLM', issuer: null },
    assetB: { code: 'USD', issuer: ISSUER_A },
  },
]

interface MockWebhook {
  id: string
  network: string
  url: string
  assetA: string
  assetAIssuer: string | null
  assetB: string
  assetBIssuer: string | null
  threshold: number
  direction: string
  secret: string
  armed: boolean | null
  lastFiredAt: Date | null
  lastAttemptAt: Date | null
  createdAt: Date
}

function makeWebhook(overrides: Partial<MockWebhook> = {}): MockWebhook {
  return {
    id: 'wh-testnet',
    network: 'testnet',
    url: TESTNET_URL,
    assetA: 'XLM',
    assetAIssuer: null,
    assetB: 'USD',
    assetBIssuer: null,
    threshold: 0.1,
    direction: 'above',
    secret: 'secret-testnet',
    armed: true,
    lastFiredAt: null,
    lastAttemptAt: null,
    createdAt: new Date(),
    ...overrides,
  }
}

let webhooks: MockWebhook[]
/** Stored `alert_price_states`, keyed `${network}:${pairKey}` — the DB is the only state. */
let priceState: Map<string, string>

function stateKey(network: string, pairKey: string): string {
  return `${network}:${pairKey}`
}

function primePriceState(network: string, pairKey: string, price: string): void {
  priceState.set(stateKey(network, pairKey), price)
}

function aggregateReturns(
  price: number,
  extra: Partial<{ stale: boolean; confidence: 'high' | 'medium' | 'low' | 'unknown' }> = {},
): void {
  mocks.getAggregatedPrice.mockResolvedValue({
    price,
    stale: false,
    confidence: 'high',
    ...extra,
  })
}

function aggregateSequence(...prices: number[]): void {
  const queue = [...prices]
  mocks.getAggregatedPrice.mockImplementation(async () => {
    const next = queue.shift()
    if (next === undefined) throw new Error('aggregate price sequence exhausted')
    return { price: next, stale: false, confidence: 'high' }
  })
}

describe('#775 pair-level price alerts', () => {
  beforeEach(async () => {
    await flushAlertDeliveries()
    vi.clearAllMocks()
    stopAlertEvaluator()

    mocks.getActivePairs.mockReturnValue(DEFAULT_PAIRS)
    webhooks = [makeWebhook()]
    priceState = new Map()

    mocks.prisma.webhook.findMany.mockImplementation(async (args: any) => {
      const network = args?.where?.network
      return webhooks.filter(wh => wh.network === network).map(wh => ({ ...wh }))
    })

    // Faithful simulation of the conditional SQL UPDATE on `webhooks`.
    mocks.prisma.webhook.updateMany.mockImplementation(async (args: any) => {
      const where = args?.where ?? {}
      const data = args?.data ?? {}
      const wh = webhooks.find(w => w.id === where.id)
      if (!wh) return { count: 0 }

      if ('armed' in where && wh.armed !== where.armed) return { count: 0 }

      if (Array.isArray(where.OR)) {
        const matchesCooldown = where.OR.some((clause: any) => {
          if (clause.lastFiredAt === null) return wh.lastFiredAt === null
          if (clause.lastFiredAt?.lte instanceof Date) {
            return wh.lastFiredAt !== null && wh.lastFiredAt.getTime() <= clause.lastFiredAt.lte.getTime()
          }
          return false
        })
        if (!matchesCooldown) return { count: 0 }
      }

      if ('armed' in data) wh.armed = data.armed
      if ('lastFiredAt' in data) wh.lastFiredAt = data.lastFiredAt
      if ('lastAttemptAt' in data) wh.lastAttemptAt = data.lastAttemptAt
      return { count: 1 }
    })

    mocks.prisma.webhook.update.mockImplementation(async (args: any) => {
      const wh = webhooks.find(w => w.id === args?.where?.id)
      if (!wh) throw new Error('Webhook not found')
      Object.assign(wh, args.data)
      return { ...wh }
    })

    mocks.prisma.alertPriceState.findMany.mockImplementation(async (args: any) => {
      const network = args?.where?.network
      const pairKeys: string[] = args?.where?.pairKey?.in ?? []
      return pairKeys
        .map(pairKey => {
          const price = priceState.get(stateKey(network, pairKey))
          return price === undefined ? null : { network, pairKey, price }
        })
        .filter((row): row is { network: string; pairKey: string; price: string } => row !== null)
    })

    mocks.prisma.alertPriceState.upsert.mockImplementation(async (args: any) => {
      const { network, pairKey } = args.where.network_pairKey
      const key = stateKey(network, pairKey)
      const exists = priceState.has(key)
      priceState.set(key, (exists ? args.update : args.create).price)
      return {}
    })

    mocks.prisma.webhookDeliveryFailure.create.mockResolvedValue({})
    mocks.prisma.webhookDeliveryFailure.deleteMany.mockResolvedValue({})

    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response)
  })

  it('fires one alert per matching webhook for one aggregate crossing, however many venues reported it', async () => {
    webhooks = [makeWebhook({ id: 'wh-a' }), makeWebhook({ id: 'wh-b' })]
    primePriceState('testnet', 'XLM-USD', '0.08')
    aggregateReturns(0.11)

    const result = await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()

    expect(result).toEqual({ pairsEvaluated: 1, pairsSeeded: 0 })
    expect(global.fetch).toHaveBeenCalledTimes(2)

    const [, opts] = (global.fetch as any).mock.calls[0]
    const payload = JSON.parse(opts.body)
    expect(payload).toMatchObject({ assetA: 'XLM', assetB: 'USD', price: 0.11, threshold: 0.1, direction: 'above' })
    expect(priceState.get(stateKey('testnet', 'XLM-USD'))).toBe('0.11')
    expect(webhooks.every(w => w.armed === false && w.lastFiredAt !== null)).toBe(true)

    // Staying above the threshold is not another crossing even if cool-down elapsed.
    webhooks.forEach(w => { w.lastFiredAt = null })
    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('fires exactly once when the price climbs gradually through the dead band over several samples', async () => {
    // Threshold 0.12 with 10 bps dead band => band is [0.11988, 0.12012].
    // Gradual climb: 0.1195 (baseline) -> 0.1199 (inside band) -> 0.1201 (crosses) -> 0.13.
    webhooks = [makeWebhook({ threshold: 0.12, armed: null })]
    aggregateSequence(0.1195, 0.1199, 0.1201, 0.13)

    // 1. First observation seeds state & arms webhook below the band without firing.
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).not.toHaveBeenCalled()
    expect(webhooks[0].armed).toBe(true)

    // 2. Price steps into the dead band (0.1199): webhook MUST stay armed.
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).not.toHaveBeenCalled()
    expect(webhooks[0].armed).toBe(true)

    // 3. Price crosses 0.12 (0.1201): fires exactly once and disarms.
    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(JSON.parse((global.fetch as any).mock.calls[0][1].body).price).toBe(0.1201)
    expect(webhooks[0].armed).toBe(false)

    // 4. Price keeps climbing to 0.13: stays disarmed, does not re-fire.
    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(webhooks[0].armed).toBe(false)
  })

  it('does not fire on every poll for two pools sitting on either side of the threshold', async () => {
    webhooks = [makeWebhook({ threshold: 0.12, armed: false })]
    primePriceState('testnet', 'XLM-USD', '0.11995')
    aggregateSequence(0.12005, 0.11995, 0.12005, 0.11995)

    for (let poll = 0; poll < 4; poll++) {
      await evaluateAlertsOnce('testnet')
    }

    expect(global.fetch).not.toHaveBeenCalled()
    expect(webhooks[0].armed).toBe(false)
  })

  it('re-arms only when price leaves the dead band on the far side, then fires on the next crossing', async () => {
    webhooks = [makeWebhook({ threshold: 0.12, armed: false })]
    primePriceState('testnet', 'XLM-USD', '0.1201')

    // 0.1200 -> 0.1202 -> 0.11999: never leaves [0.11988, 0.12012] on the far side.
    aggregateSequence(0.12, 0.1202, 0.119_99)
    for (let poll = 0; poll < 3; poll++) await evaluateAlertsOnce('testnet')
    expect(global.fetch).not.toHaveBeenCalled()
    expect(webhooks[0].armed).toBe(false)

    // Drops well below the band (0.11 <= 0.11988): re-arms without firing.
    aggregateReturns(0.11)
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).not.toHaveBeenCalled()
    expect(webhooks[0].armed).toBe(true)

    // Crosses back above 0.12 -> fires once.
    aggregateReturns(0.13)
    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(webhooks[0].armed).toBe(false)
  })

  it('skips evaluation without advancing stored price or changing webhook state when aggregate is stale', async () => {
    webhooks = [makeWebhook({ threshold: 0.12, armed: true })]
    primePriceState('testnet', 'XLM-USD', '0.11')
    aggregateReturns(0.13, { stale: true, confidence: 'low' })

    await evaluateAlertsOnce('testnet')

    expect(global.fetch).not.toHaveBeenCalled()
    expect(priceState.get(stateKey('testnet', 'XLM-USD'))).toBe('0.11')
    expect(webhooks[0].armed).toBe(true)
    expect(webhooks[0].lastFiredAt).toBeNull()
  })

  it('only fires a split market when the aggregate price crosses', async () => {
    webhooks = [makeWebhook({ threshold: 0.12 })]
    primePriceState('testnet', 'XLM-USD', '0.118')
    aggregateSequence(0.118, 0.118)
    await evaluateAlertsOnce('testnet')
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).not.toHaveBeenCalled()

    aggregateReturns(0.121)
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).toHaveBeenCalledOnce()
  })

  it('seeds the first observation without alerting, and a restart neither loses nor invents a crossing', async () => {
    webhooks = [makeWebhook({ armed: null })]
    aggregateReturns(0.11)
    const first = await evaluateAlertsOnce('testnet')
    expect(first).toEqual({ pairsEvaluated: 1, pairsSeeded: 1 })
    expect(global.fetch).not.toHaveBeenCalled()
    expect(priceState.get(stateKey('testnet', 'XLM-USD'))).toBe('0.11')
    // Already above threshold on first observation -> initialized disarmed.
    expect(webhooks[0].armed).toBe(false)

    // Restart after price had been observed below threshold (armed persisted in DB):
    // crossing that happened while down is still delivered.
    priceState.set(stateKey('testnet', 'XLM-USD'), '0.08')
    webhooks[0].armed = true
    aggregateReturns(0.11)
    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(webhooks[0].armed).toBe(false)

    // Restart with no stored state invents nothing.
    priceState.clear()
    webhooks[0].armed = null
    webhooks[0].lastFiredAt = null
    await evaluateAlertsOnce('testnet')
    expect(global.fetch).toHaveBeenCalledOnce()
  })

  it('prevents double delivery when two instances race on the conditional row update', async () => {
    webhooks = [makeWebhook({ armed: true })]
    primePriceState('testnet', 'XLM-USD', '0.08')
    aggregateReturns(0.11)

    // Simulate a concurrent instance having already claimed the row between
    // findMany and updateMany (updateMany returns count: 0).
    mocks.prisma.webhook.updateMany.mockResolvedValueOnce({ count: 0 })

    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).not.toHaveBeenCalled()
    expect(mocks.prisma.webhook.update).not.toHaveBeenCalled()
  })

  it('re-arms on failed delivery without losing the alert or starting cool-down, and drops (not defers) a second crossing inside cool-down', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
      webhooks = [makeWebhook({ threshold: 0.1, armed: true })]
      primePriceState('testnet', 'XLM-USD', '0.08')

      // 1. Failed delivery (400 client error -> no retries): re-arms row and does NOT stamp lastFiredAt.
      global.fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 400 } as Response)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(webhooks[0].armed).toBe(true)
      expect(webhooks[0].lastFiredAt).toBeNull()

      // 2a. The very next pass, price STILL above threshold: the alert stays
      // armed but the failing endpoint is not called again yet.
      global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response)
      vi.advanceTimersByTime(15_000)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(0)
      expect(webhooks[0].armed).toBe(true)

      // 2b. Once the back-off has passed it retries and succeeds, without the
      // price having to leave the band first.
      vi.advanceTimersByTime(DELIVERY_RETRY_BACKOFF_MS)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(webhooks[0].armed).toBe(false)
      expect(webhooks[0].lastFiredAt).not.toBeNull()
      expect(webhooks[0].lastAttemptAt).toBeNull()

      // 3. Second real crossing inside 300s (at +100s) is DROPPED (disarmed without delivery).
      vi.advanceTimersByTime(50_000)
      aggregateReturns(0.08)
      await evaluateAlertsOnce('testnet')
      expect(webhooks[0].armed).toBe(true)

      vi.advanceTimersByTime(50_000)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(webhooks[0].armed).toBe(false)

      // 4. Advancing past 300s while price stays at 0.11 does NOT deliver the dropped crossing.
      vi.advanceTimersByTime(300_000)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(1)

      // 5. Re-arming after cool-down expires allows the next real crossing to deliver.
      aggregateReturns(0.08)
      await evaluateAlertsOnce('testnet')
      expect(webhooks[0].armed).toBe(true)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not call a dead endpoint on every pass while the price stays past the threshold', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
      webhooks = [makeWebhook({ threshold: 0.1, armed: true })]
      primePriceState('testnet', 'XLM-USD', '0.08')
      global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response)

      // Twenty passes, fifteen seconds apart: five minutes with the price
      // sitting past the threshold and the endpoint refusing every call.
      for (let pass = 0; pass < 20; pass++) {
        aggregateReturns(0.11)
        await evaluateAlertsOnce('testnet')
        await flushAlertDeliveries()
        vi.advanceTimersByTime(15_000)
      }

      // One attempt, not twenty. The alert is still armed, so it is not lost.
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(mocks.prisma.webhookDeliveryFailure.create).toHaveBeenCalledTimes(1)
      expect(webhooks[0].armed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('picks up an alert whose claim was abandoned by a process that stopped mid-delivery', async () => {
    vi.useFakeTimers()
    try {
      const now = new Date('2026-12-01T12:00:00.000Z')
      vi.setSystemTime(now)
      // Claimed six minutes ago, never delivered, never re-armed.
      webhooks = [
        makeWebhook({ threshold: 0.1, armed: false, lastAttemptAt: new Date(now.getTime() - 6 * 60_000) }),
      ]
      primePriceState('testnet', 'XLM-USD', '0.11')
      aggregateReturns(0.11)

      await evaluateAlertsOnce('testnet')
      expect(webhooks[0].armed).toBe(true)
      expect(global.fetch).not.toHaveBeenCalled()

      vi.advanceTimersByTime(15_000)
      aggregateReturns(0.11)
      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(webhooks[0].lastFiredAt).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves a claim alone while its delivery could still be in progress', async () => {
    vi.useFakeTimers()
    try {
      const now = new Date('2026-12-01T12:00:00.000Z')
      vi.setSystemTime(now)
      // Claimed ten seconds ago by another instance: still inside one delivery.
      webhooks = [makeWebhook({ threshold: 0.1, armed: false, lastAttemptAt: new Date(now.getTime() - 10_000) })]
      primePriceState('testnet', 'XLM-USD', '0.11')
      aggregateReturns(0.11)

      await evaluateAlertsOnce('testnet')
      await flushAlertDeliveries()

      expect(webhooks[0].armed).toBe(false)
      expect(global.fetch).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-arms after all three retry attempts fail on 5xx', async () => {
    vi.useFakeTimers()
    try {
      webhooks = [makeWebhook({ threshold: 0.1, armed: true })]
      primePriceState('testnet', 'XLM-USD', '0.08')
      aggregateReturns(0.11)

      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
        .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
        .mockResolvedValueOnce({ ok: false, status: 503 } as Response)

      await evaluateAlertsOnce('testnet')
      // Claimed immediately while retries are in flight.
      expect(webhooks[0].armed).toBe(false)

      await vi.runAllTimersAsync()
      await flushAlertDeliveries()

      expect(global.fetch).toHaveBeenCalledTimes(3)
      expect(webhooks[0].armed).toBe(true)
      expect(webhooks[0].lastFiredAt).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not block other pairs or subsequent passes when one webhook endpoint is slow', async () => {
    mocks.getActivePairs.mockReturnValue([
      { pairKey: 'XLM-USD', assetA: { code: 'XLM', issuer: null }, assetB: { code: 'USD', issuer: null } },
      { pairKey: 'XLM-EURC', assetA: { code: 'XLM', issuer: null }, assetB: { code: 'EURC', issuer: null } },
    ])

    const SLOW_URL = 'https://slow.example.com/webhook'
    const FAST_URL = 'https://fast.example.com/webhook'
    webhooks = [
      makeWebhook({ id: 'wh-slow', url: SLOW_URL, assetA: 'XLM', assetB: 'USD', armed: true }),
      makeWebhook({ id: 'wh-fast', url: FAST_URL, assetA: 'XLM', assetB: 'EURC', armed: true }),
    ]
    primePriceState('testnet', 'XLM-USD', '0.08')
    primePriceState('testnet', 'XLM-EURC', '0.08')
    aggregateReturns(0.11)

    let releaseSlow!: (res: Response) => void
    const slowFetchPromise = new Promise<Response>(resolve => {
      releaseSlow = resolve
    })

    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url === SLOW_URL) return slowFetchPromise
      return { ok: true, status: 200 } as Response
    })

    // Evaluation pass must complete immediately without awaiting the slow endpoint.
    const result = await evaluateAlertsOnce('testnet')
    expect(result).toEqual({ pairsEvaluated: 2, pairsSeeded: 0 })
    expect(global.fetch).toHaveBeenCalledTimes(2)

    // Wait a microtask turn so the fast endpoint's DB update finishes while slow is still pending.
    await Promise.resolve()
    await Promise.resolve()
    expect(webhooks.find(w => w.id === 'wh-fast')?.lastFiredAt).not.toBeNull()
    expect(webhooks.find(w => w.id === 'wh-slow')?.lastFiredAt).toBeNull()
    expect(webhooks.find(w => w.id === 'wh-slow')?.armed).toBe(false)

    // Release slow endpoint with failure -> slow webhook re-arms without losing the alert.
    releaseSlow({ ok: false, status: 400 } as Response)
    await flushAlertDeliveries()
    expect(webhooks.find(w => w.id === 'wh-slow')?.armed).toBe(true)
    expect(webhooks.find(w => w.id === 'wh-slow')?.lastFiredAt).toBeNull()
  })

  it('joins webhooks to pairs by stored issuer so two same-code pairs with different issuers do not cross-fire', async () => {
    mocks.getActivePairs.mockReturnValue([
      {
        pairKey: `USDC:${ISSUER_A}/XLM`,
        assetA: { code: 'XLM', issuer: null },
        assetB: { code: 'USDC', issuer: ISSUER_A },
      },
      {
        pairKey: `USDC:${ISSUER_B}/XLM`,
        assetA: { code: 'XLM', issuer: null },
        assetB: { code: 'USDC', issuer: ISSUER_B },
      },
    ])

    webhooks = [
      makeWebhook({
        id: 'wh-issuer-b',
        assetA: 'XLM',
        assetAIssuer: null,
        assetB: 'USDC',
        assetBIssuer: ISSUER_B,
        threshold: 0.1,
        armed: true,
      }),
      makeWebhook({
        id: 'wh-issuer-a',
        assetA: 'XLM',
        assetAIssuer: null,
        assetB: 'USDC',
        assetBIssuer: ISSUER_A,
        threshold: 0.1,
        armed: true,
      }),
    ]
    primePriceState('testnet', `USDC:${ISSUER_A}/XLM`, '0.08')
    primePriceState('testnet', `USDC:${ISSUER_B}/XLM`, '0.08')

    // Issuer A crosses 0.10, Issuer B stays at 0.08:
    // only wh-issuer-a fires; wh-issuer-b stays armed.
    mocks.getAggregatedPrice.mockImplementation(async (pairKey: string) => ({
      price: pairKey === `USDC:${ISSUER_A}/XLM` ? 0.11 : 0.08,
      stale: false,
      confidence: 'high',
    }))

    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(webhooks.find(w => w.id === 'wh-issuer-a')?.armed).toBe(false)
    expect(webhooks.find(w => w.id === 'wh-issuer-b')?.armed).toBe(true)

    // Now Issuer B crosses 0.10: only wh-issuer-b fires (wh-issuer-a never binds to Issuer B).
    webhooks.find(w => w.id === 'wh-issuer-a')!.armed = true
    webhooks.find(w => w.id === 'wh-issuer-a')!.lastFiredAt = null
    mocks.getAggregatedPrice.mockImplementation(async (pairKey: string) => ({
      price: pairKey === `USDC:${ISSUER_B}/XLM` ? 0.11 : 0.08,
      stale: false,
      confidence: 'high',
    }))

    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(webhooks.find(w => w.id === 'wh-issuer-b')?.armed).toBe(false)
    expect(webhooks.find(w => w.id === 'wh-issuer-a')?.armed).toBe(true)
  })

  it('evaluates testnet and mainnet separately', async () => {
    webhooks = [
      makeWebhook({ id: 'wh-testnet', armed: true }),
      makeWebhook({ id: 'wh-mainnet', network: 'mainnet', url: MAINNET_URL, armed: false }),
    ]
    primePriceState('testnet', 'XLM-USD', '0.08')
    primePriceState('mainnet', 'XLM-USD', '0.11')

    aggregateReturns(0.11)

    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    expect((global.fetch as any).mock.calls[0][0]).toBe(TESTNET_URL)

    // Mainnet webhook is disarmed at 0.11 -> no crossing and stored price stays 0.11.
    await evaluateAlertsOnce('mainnet')
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(priceState.get(stateKey('mainnet', 'XLM-USD'))).toBe('0.11')

    // Dropping to 0.08 re-arms mainnet webhook, then moving to 0.11 fires only mainnet.
    aggregateReturns(0.08)
    await evaluateAlertsOnce('mainnet')
    expect(webhooks.find(w => w.id === 'wh-mainnet')?.armed).toBe(true)

    aggregateReturns(0.11)
    await evaluateAlertsOnce('mainnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect((global.fetch as any).mock.calls[1][0]).toBe(MAINNET_URL)
  })

  it('fires "below" webhooks on a downward crossing', async () => {
    webhooks = [makeWebhook({ direction: 'below', threshold: 0.1, armed: true })]
    primePriceState('testnet', 'XLM-USD', '0.13')
    aggregateReturns(0.09)

    await evaluateAlertsOnce('testnet')
    await flushAlertDeliveries()
    expect(global.fetch).toHaveBeenCalledOnce()
    const [, opts] = (global.fetch as any).mock.calls[0]
    expect(JSON.parse(opts.body)).toMatchObject({ price: 0.09, direction: 'below' })
  })

  it('only aggregates pairs that somebody subscribed to', async () => {
    webhooks = [makeWebhook({ assetA: 'EURC', assetB: 'USD', id: 'wh-other' })]
    aggregateReturns(0.11)

    const result = await evaluateAlertsOnce('testnet')
    expect(result).toEqual({ pairsEvaluated: 0, pairsSeeded: 0 })
    expect(mocks.getAggregatedPrice).not.toHaveBeenCalled()
  })

  it('evaluates on a timer and stops cleanly', async () => {
    vi.useFakeTimers()
    try {
      webhooks = [makeWebhook({ threshold: 0.12, armed: true })]
      primePriceState('testnet', 'XLM-USD', '0.1')
      aggregateReturns(0.1)

      startAlertEvaluator('testnet', 1_000)
      startAlertEvaluator('testnet', 1_000)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(mocks.getAggregatedPrice).toHaveBeenCalledTimes(1)

      stopAlertEvaluator()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mocks.getAggregatedPrice).toHaveBeenCalledTimes(1)
    } finally {
      stopAlertEvaluator()
      vi.useRealTimers()
    }
  })
})

describe('#775 dead band in crossesThreshold', () => {
  it('re-arms only after the price has left the band', () => {
    const above = { threshold: 0.12, direction: 'above' }
    expect(crossesThreshold(above, 0.11995, 0.121)).toBe(true)
    expect(crossesThreshold(above, 0.11995, 0.121, { deadBandBps: 10 })).toBe(false)
    expect(crossesThreshold(above, 0.119, 0.121, { deadBandBps: 10 })).toBe(true)

    const below = { threshold: 0.12, direction: 'below' }
    expect(crossesThreshold(below, 0.12005, 0.119, { deadBandBps: 10 })).toBe(false)
    expect(crossesThreshold(below, 0.121, 0.119, { deadBandBps: 10 })).toBe(true)
  })

  it('scales the band with the threshold rather than using an absolute offset', () => {
    expect(crossesThreshold({ threshold: 60_000, direction: 'above' }, 59_950, 60_100, { deadBandBps: 10 })).toBe(false)
    expect(crossesThreshold({ threshold: 60_000, direction: 'above' }, 59_900, 60_100, { deadBandBps: 10 })).toBe(true)
  })
})
