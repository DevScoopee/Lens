import { prisma } from './db'
import { activeNetwork, config, type NetworkName } from './config'
import {
  buildThresholdAlertPayload,
  crossesThreshold,
  deliverJsonWithRetries,
  type ThresholdAlertSubscription,
} from './alerts'

export interface PriceUpdate {
  assetA: string
  assetB: string
  previousPrice: number
  currentPrice: number
  network?: NetworkName
}

/**
 * Signs and delivers a single threshold crossing payload, returning whether
 * delivery succeeded (HTTP 2xx) so callers only start cool-downs on success.
 */
export function deliverThresholdAlert(
  webhook: Pick<ThresholdAlertSubscription, 'url' | 'threshold' | 'secret'> & { direction: string },
  assetA: string,
  assetB: string,
  currentPrice: number,
  timestamp = new Date().toISOString(),
): Promise<boolean> {
  return deliverJsonWithRetries(
    webhook.url,
    buildThresholdAlertPayload(webhook, assetA, assetB, currentPrice, timestamp),
    webhook.secret,
  )
}

/**
 * Stateless threshold dispatch helper for direct callers/tests; production
 * pair-level evaluation runs in `src/alerts/evaluator.ts`, which owns the
 * durable armed/fired state and database-backed cool-down (#775).
 */
export async function dispatchPriceUpdate(update: PriceUpdate): Promise<void> {
  const { assetA, assetB, previousPrice, currentPrice, network = activeNetwork } = update

  const webhooks = await prisma.webhook.findMany({
    where: {
      network,
      assetA: assetA.toUpperCase(),
      assetB: assetB.toUpperCase(),
    },
  })

  if (webhooks.length === 0) return

  const triggered = webhooks.filter(wh =>
    crossesThreshold(wh, previousPrice, currentPrice, { deadBandBps: config.alerts.deadBandBps })
  )

  if (triggered.length === 0) return

  const timestamp = new Date().toISOString()

  await Promise.allSettled(
    triggered.map(wh => deliverThresholdAlert(wh, assetA, assetB, currentPrice, timestamp))
  )
}
