export type ThresholdDirection = 'above' | 'below'

export interface ThresholdAlertSubscription {
  id: string
  url: string
  assetA: string
  assetB: string
  threshold: number
  direction: ThresholdDirection
  secret: string
}

export interface ThresholdAlertPayload {
  assetA: string
  assetB: string
  price: number
  threshold: number
  direction: ThresholdDirection
  timestamp: string
}

function isThresholdDirection(value: string): value is ThresholdDirection {
  return value === 'above' || value === 'below'
}

export interface ThresholdOptions {
  /**
   * Dead band around the threshold, in basis points (1 bps = 0.01%).
   *
   * A crossing only counts once the price has been this far on the *other*
   * side of the threshold first — i.e. the alert re-arms only after the price
   * leaves the band. Without it, a price hovering on the line (an aggregate
   * that oscillates between 0.119 and 0.121 around 0.12) alternates across the
   * threshold on every sample and fires a fresh alert each time (#775).
   *
   * 0 keeps the plain strict comparison, which is what the client-side alert
   * bot in `examples/alert-bot` uses.
   */
  deadBandBps?: number
}

function computeBandOffset(threshold: number, options: ThresholdOptions = {}): number {
  // Band offset in price units. Relative to the threshold (not absolute) so a
  // 10 bps band is equally tight for XLM at 0.12 and BTC at 60,000.
  return (Math.max(0, options.deadBandBps ?? 0) / 10_000) * Math.abs(threshold)
}

/**
 * True when `price` sits on the far (re-arm) side of the threshold's dead band.
 * A webhook only arms once the price has visited this side, so gradual climbs
 * through the band stay armed and hovering inside the band does not re-arm.
 */
export function isOnFarSideOfBand(
  subscription: Pick<ThresholdAlertSubscription, 'threshold'> & { direction: string },
  price: number,
  options: ThresholdOptions = {},
): boolean {
  if (!isThresholdDirection(subscription.direction)) {
    throw new Error(`Unsupported threshold direction: ${subscription.direction}`)
  }
  const bandOffset = computeBandOffset(subscription.threshold, options)
  if (subscription.direction === 'above') {
    return bandOffset > 0
      ? price <= subscription.threshold - bandOffset
      : price < subscription.threshold
  }
  return bandOffset > 0
    ? price >= subscription.threshold + bandOffset
    : price > subscription.threshold
}

/**
 * True when `price` has reached or passed the webhook's trigger side.
 */
export function hasCrossedThreshold(
  subscription: Pick<ThresholdAlertSubscription, 'threshold'> & { direction: string },
  price: number,
): boolean {
  if (!isThresholdDirection(subscription.direction)) {
    throw new Error(`Unsupported threshold direction: ${subscription.direction}`)
  }
  return subscription.direction === 'above'
    ? price >= subscription.threshold
    : price <= subscription.threshold
}

export function crossesThreshold(
  subscription: Pick<ThresholdAlertSubscription, 'threshold'> & { direction: string },
  previousPrice: number,
  currentPrice: number,
  options: ThresholdOptions = {},
): boolean {
  return (
    isOnFarSideOfBand(subscription, previousPrice, options) &&
    hasCrossedThreshold(subscription, currentPrice)
  )
}

export function buildThresholdAlertPayload(
  subscription: Pick<ThresholdAlertSubscription, 'threshold'> & { direction: string },
  assetA: string,
  assetB: string,
  price: number,
  timestamp = new Date().toISOString(),
): ThresholdAlertPayload {
  if (!isThresholdDirection(subscription.direction)) {
    throw new Error(`Unsupported threshold direction: ${subscription.direction}`)
  }

  return {
    assetA,
    assetB,
    price,
    threshold: subscription.threshold,
    direction: subscription.direction,
    timestamp,
  }
}