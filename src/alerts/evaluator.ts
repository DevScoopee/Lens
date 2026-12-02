/**
 * Pair-level price alert evaluation (#775).
 *
 * A webhook is a subscription to a PAIR, a threshold and a direction. It used
 * to be checked against each venue's own previous price, which meant one market
 * move fired one alert per venue, two pools of the same pair sitting on either
 * side of the threshold fired on every poll, and a split market in which no
 * single venue ever crossed fired nothing at all.
 *
 * So the price an alert is checked against is "the price of the pair": the
 * aggregate `GET /price` serves (`getAggregatedPrice` — 1h VWAP, falling back
 * to 24h VWAP then AMM spot), read once per pair per evaluation.
 *
 * Three properties follow from how this runs:
 *
 * - **One previous value per (pair, network), persisted.** It lives in the
 *   `alert_price_states` table, so a restart resumes from the last price an
 *   evaluation saw instead of losing the crossing that happened meanwhile or
 *   inventing one by treating the first post-restart price as the previous
 *   price. The very first observation of a pair only seeds the row; it never
 *   alerts, because there is no previous price to have crossed from.
 * - **Off the ingestion hot path.** Venue adapters no longer dispatch alerts;
 *   this evaluator is a timer per network (`ALERT_EVALUATION_INTERVAL_MS`,
 *   default 15s) that reads the aggregate and checks the webhooks. A pair with
 *   no webhook costs nothing: webhooks are read once per pass and only pairs
 *   somebody subscribed to are aggregated.
 * - **Network-scoped.** Webhooks are queried for one network, pairs come from
 *   that network's registry, and the state row is keyed by network, so testnet
 *   and mainnet never share a price or trigger each other's alerts.
 */

import { prisma } from '../db'
import { activeNetwork, config, type NetworkName } from '../config'
import { getActivePairs } from '../pairsRegistry'
import { getAggregatedPrice } from '../aggregator/vwap'
import { createLogger } from '../logger'
import { deliverThresholdAlert } from '../webhookDispatcher'
import { hasCrossedThreshold, isOnFarSideOfBand } from './threshold'
import type { WatchedPair } from '../types'

const log = createLogger('alerts:evaluator')

export interface AlertEvaluationResult {
  /** Pairs with at least one matching webhook that were checked this pass. */
  pairsEvaluated: number
  /** Pairs observed for the first time: their price was recorded, no alert fired. */
  pairsSeeded: number
}

interface ParsedAssetRef {
  code: string
  issuer: string | null
}

function parseAssetRef(raw: string): ParsedAssetRef {
  const trimmed = raw.trim()
  if (trimmed.toLowerCase() === 'native') return { code: 'XLM', issuer: null }
  const [code = '', issuer] = trimmed.split(':')
  return {
    code: code.toUpperCase(),
    issuer: issuer ? issuer.toUpperCase() : null,
  }
}

function matchesAssetSide(
  whSide: ParsedAssetRef,
  pairSide: { code: string; issuer?: string | null },
): boolean {
  if (whSide.code !== pairSide.code.toUpperCase()) return false
  if (!whSide.issuer) return true
  return !!pairSide.issuer && whSide.issuer === pairSide.issuer.toUpperCase()
}

/**
 * Resolves a webhook subscription to at most one watched pair on `network`,
 * honouring the issuer when supplied so two pairs sharing asset codes with
 * different issuers never both fire the same webhook.
 */
function matchWebhookToPair(
  wh: { assetA: string; assetB: string; assetAIssuer?: string | null; assetBIssuer?: string | null },
  pairs: readonly WatchedPair[],
): WatchedPair | undefined {
  const parsedA = parseAssetRef(wh.assetA)
  const parsedB = parseAssetRef(wh.assetB)
  const whA: ParsedAssetRef = {
    code: parsedA.code,
    issuer: wh.assetAIssuer ? wh.assetAIssuer.toUpperCase() : parsedA.issuer,
  }
  const whB: ParsedAssetRef = {
    code: parsedB.code,
    issuer: wh.assetBIssuer ? wh.assetBIssuer.toUpperCase() : parsedB.issuer,
  }
  return pairs.find(pair => matchesAssetSide(whA, pair.assetA) && matchesAssetSide(whB, pair.assetB))
}

function isWithinCooldown(
  lastFiredAt: Date | string | null | undefined,
  nowMs: number,
  cooldownSeconds: number,
): boolean {
  if (cooldownSeconds <= 0 || !lastFiredAt) return false
  const lastMs = lastFiredAt instanceof Date ? lastFiredAt.getTime() : new Date(lastFiredAt).getTime()
  return Number.isFinite(lastMs) && nowMs - lastMs < cooldownSeconds * 1000
}

const pendingDeliveries = new Set<Promise<void>>()
const inFlightDeliveryIds = new Set<string>()

/**
 * Awaits any background webhook deliveries dispatched by earlier evaluation
 * passes. Used by tests and shutdown hooks; the evaluation pass itself never
 * blocks on slow webhook endpoints.
 */
export async function flushAlertDeliveries(): Promise<void> {
  while (pendingDeliveries.size > 0) {
    await Promise.allSettled(Array.from(pendingDeliveries))
  }
}

async function rearmFailedWebhook(webhookId: string): Promise<void> {
  await prisma.webhook.updateMany({
    where: { id: webhookId, armed: false },
    data: { armed: true },
  })
}

function dispatchThresholdDelivery(
  wh: Parameters<typeof deliverThresholdAlert>[0] & { id: string },
  assetACode: string,
  assetBCode: string,
  currentPrice: number,
  timestamp: string,
  nowMs: number,
): void {
  inFlightDeliveryIds.add(wh.id)
  const delivery = deliverThresholdAlert(
    wh,
    assetACode,
    assetBCode,
    currentPrice,
    timestamp,
  )
    .then(async delivered => {
      if (delivered) {
        await prisma.webhook.update({
          where: { id: wh.id },
          data: { lastFiredAt: new Date(nowMs) },
        }).catch(err => {
          // Webhook may have been deleted while delivery was in flight.
          if (err?.code !== 'P2025') throw err
        })
      } else {
        await rearmFailedWebhook(wh.id)
      }
    })
    .catch(async err => {
      log.error({ err, webhookId: wh.id }, 'threshold alert delivery failed; re-arming webhook')
      await rearmFailedWebhook(wh.id).catch(rearmErr => {
        log.error({ err: rearmErr, webhookId: wh.id }, 'failed to re-arm webhook after delivery error')
      })
    })
    .finally(() => {
      inFlightDeliveryIds.delete(wh.id)
      pendingDeliveries.delete(delivery)
    })

  pendingDeliveries.add(delivery)
}

/**
 * One evaluation pass for `network`: read the aggregate price of every watched
 * pair that has webhooks, skip stale observations, maintain each webhook's
 * durable armed/fired state, and claim crossings with a single conditional
 * update before launching delivery in the background so a slow endpoint never
 * stalls other pairs and failed deliveries re-arm the subscription.
 *
 * Exported (rather than only used by the timer) so tests can drive a pass.
 */
export async function evaluateAlertsOnce(
  network: NetworkName = activeNetwork
): Promise<AlertEvaluationResult> {
  const webhooks = await prisma.webhook.findMany({
    where: { network },
  })

  if (webhooks.length === 0) return { pairsEvaluated: 0, pairsSeeded: 0 }

  const watchedPairs = getActivePairs(network)
  const grouped = new Map<string, { pair: WatchedPair; webhooks: typeof webhooks }>()

  for (const wh of webhooks) {
    const pair = matchWebhookToPair(wh, watchedPairs)
    if (!pair) continue
    let entry = grouped.get(pair.pairKey)
    if (!entry) {
      entry = { pair, webhooks: [] }
      grouped.set(pair.pairKey, entry)
    }
    entry.webhooks.push(wh)
  }

  if (grouped.size === 0) return { pairsEvaluated: 0, pairsSeeded: 0 }

  const pairKeys = Array.from(grouped.keys())
  const existingStates = await prisma.alertPriceState.findMany({
    where: { network, pairKey: { in: pairKeys } },
  })
  const stateByPair = new Map(existingStates.map(s => [s.pairKey, Number(s.price)]))

  const deadBandBps = config.alerts.deadBandBps
  const cooldownSeconds = config.alerts.cooldownSeconds
  const cooldownMs = Math.max(0, cooldownSeconds) * 1000

  let pairsEvaluated = 0
  let pairsSeeded = 0

  for (const { pair, webhooks: pairWebhooks } of grouped.values()) {
    pairsEvaluated++

    const aggregated = await getAggregatedPrice(pair.pairKey, network)
    const currentPrice = aggregated.price

    // Skip observations with no positive price or stale/unknown data without
    // advancing alert_price_states or changing any webhook's armed state.
    if (
      !Number.isFinite(currentPrice)
      || currentPrice <= 0
      || aggregated.stale
      || aggregated.confidence === 'unknown'
    ) {
      continue
    }

    const where = { network_pairKey: { network, pairKey: pair.pairKey } }
    const storedPrice = currentPrice.toString()
    const previousPrice = stateByPair.get(pair.pairKey)

    if (previousPrice === undefined) {
      // First time this pair is evaluated on this network. Seed the baseline
      // and initialize each webhook's armed state without alerting.
      pairsSeeded++
      await prisma.alertPriceState.upsert({
        where,
        create: { network, pairKey: pair.pairKey, price: storedPrice },
        update: { price: storedPrice },
      })
      for (const wh of pairWebhooks) {
        if (wh.armed === null || wh.armed === undefined) {
          await prisma.webhook.updateMany({
            where: { id: wh.id, armed: null },
            data: { armed: isOnFarSideOfBand(wh, currentPrice, { deadBandBps }) },
          })
        }
      }
      continue
    }

    if (previousPrice !== currentPrice) {
      await prisma.alertPriceState.upsert({
        where,
        create: { network, pairKey: pair.pairKey, price: storedPrice },
        update: { price: storedPrice },
      })
    }

    const nowMs = Date.now()
    const timestamp = new Date(nowMs).toISOString()

    await Promise.allSettled(
      pairWebhooks.map(async wh => {
        if (wh.armed === null || wh.armed === undefined) {
          await prisma.webhook.updateMany({
            where: { id: wh.id, armed: null },
            data: { armed: isOnFarSideOfBand(wh, currentPrice, { deadBandBps }) },
          })
          return
        }

        if (wh.armed === false) {
          if (isOnFarSideOfBand(wh, currentPrice, { deadBandBps })) {
            await prisma.webhook.updateMany({
              where: { id: wh.id, armed: false },
              data: { armed: true },
            })
          }
          return
        }

        if (!hasCrossedThreshold(wh, currentPrice)) {
          // Stay armed while approaching or traversing inside the dead band.
          return
        }

        if (isWithinCooldown(wh.lastFiredAt, nowMs, cooldownSeconds)) {
          // Second real crossing inside the cool-down window is dropped, not
          // deferred: disarm without delivering so it won't fire once expired.
          await prisma.webhook.updateMany({
            where: { id: wh.id, armed: true },
            data: { armed: false },
          })
          return
        }

        if (inFlightDeliveryIds.has(wh.id)) return

        const cutoff = new Date(nowMs - cooldownMs)
        const claimed = await prisma.webhook.updateMany({
          where: {
            id: wh.id,
            armed: true,
            ...(cooldownMs > 0
              ? { OR: [{ lastFiredAt: null }, { lastFiredAt: { lte: cutoff } }] }
              : {}),
          },
          data: { armed: false },
        })

        if (claimed.count !== 1) return

        dispatchThresholdDelivery(
          wh,
          pair.assetA.code,
          pair.assetB.code,
          currentPrice,
          timestamp,
          nowMs,
        )
      })
    )
  }

  return { pairsEvaluated, pairsSeeded }
}

const timers = new Map<NetworkName, NodeJS.Timeout>()

/**
 * Starts the periodic alert evaluator for one network. Idempotent per network:
 * a second call while a timer is live is a no-op, so startup cannot stack
 * timers.
 */
export function startAlertEvaluator(
  network: NetworkName = activeNetwork,
  intervalMs: number = config.alerts.evaluationIntervalMs
): void {
  if (timers.has(network)) return

  let inFlight = false
  const tick = () => {
    // A slow pass (aggregate queries) must not overlap the next tick: two
    // passes would read the same previous price and both fire the crossing.
    if (inFlight) return
    inFlight = true
    void evaluateAlertsOnce(network)
      .catch(err => log.error({ err, network }, 'pair-level alert evaluation failed'))
      .finally(() => { inFlight = false })
  }

  const timer = setInterval(tick, intervalMs)
  timer.unref()
  timers.set(network, timer)
  log.info({ network, intervalMs }, 'pair-level alert evaluator started')
}

export function stopAlertEvaluator(network?: NetworkName): void {
  if (network) {
    const timer = timers.get(network)
    if (timer) clearInterval(timer)
    timers.delete(network)
    return
  }
  for (const timer of timers.values()) clearInterval(timer)
  timers.clear()
}
