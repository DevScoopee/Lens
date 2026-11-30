import type { FastifyInstance } from 'fastify'
import { activeNetwork } from '../config'
import { pgPool } from '../db'
import { apiError } from '../errors'
import { createLogger } from '../logger'
import { parseAssetRef, usdPriceOf } from '../pricing/usdPrice'
import { normalizeAssetCode } from './tvl'

const log = createLogger('routes:fiat')

export const SUPPORTED_FIAT_CURRENCIES = ['USD', 'NGN', 'EUR', 'GBP', 'KES', 'ZAR', 'CAD', 'BRL'] as const
export type SupportedFiatCurrency = typeof SUPPORTED_FIAT_CURRENCIES[number]

/** Honest snapshot date for the built-in static USD-to-fiat reference rates. */
export const STATIC_FIAT_RATES_AS_OF = '2026-03-01T00:00:00.000Z'
export const FIAT_STALE_THRESHOLD_SECONDS = 86_400

const DEFAULT_RATES: Record<SupportedFiatCurrency, number> = {
  USD: 1.0,
  NGN: 1563.5, // as of 2026-03-01
  EUR: 0.92,
  GBP: 0.785,
  KES: 129.8,
  ZAR: 18.25,
  CAD: 1.36,
  BRL: 5.42,
}

const STATIC_AS_OF_MS = Date.parse(STATIC_FIAT_RATES_AS_OF)

/** Static reference rates for USD to Fiat currencies, stamped with the table's as-of date. */
export const FIAT_RATES_PER_USD: Record<SupportedFiatCurrency, { rate: number; updatedAt: number }> = {
  USD: { rate: DEFAULT_RATES.USD, updatedAt: STATIC_AS_OF_MS },
  NGN: { rate: DEFAULT_RATES.NGN, updatedAt: STATIC_AS_OF_MS },
  EUR: { rate: DEFAULT_RATES.EUR, updatedAt: STATIC_AS_OF_MS },
  GBP: { rate: DEFAULT_RATES.GBP, updatedAt: STATIC_AS_OF_MS },
  KES: { rate: DEFAULT_RATES.KES, updatedAt: STATIC_AS_OF_MS },
  ZAR: { rate: DEFAULT_RATES.ZAR, updatedAt: STATIC_AS_OF_MS },
  CAD: { rate: DEFAULT_RATES.CAD, updatedAt: STATIC_AS_OF_MS },
  BRL: { rate: DEFAULT_RATES.BRL, updatedAt: STATIC_AS_OF_MS },
}

export interface FiatRateTable {
  asOf: string
  asOfMs: number
  rates: Record<string, number>
  currencies: string[]
}

function builtInRateTable(): FiatRateTable {
  return {
    asOf: STATIC_FIAT_RATES_AS_OF,
    asOfMs: STATIC_AS_OF_MS,
    rates: { ...DEFAULT_RATES },
    currencies: [...SUPPORTED_FIAT_CURRENCIES],
  }
}

/**
 * Loads and validates an operator-supplied `FIAT_RATES_JSON` override (`{ asOf, rates }`).
 * Invalid or absent configuration is never fatal: invalid payloads log a warning and fall back
 * to the built-in static reference table.
 */
export function resolveFiatRateTable(rawJson: string | undefined = process.env.FIAT_RATES_JSON): FiatRateTable {
  if (!rawJson || rawJson.trim() === '') {
    return builtInRateTable()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    log.warn({ err }, 'ignoring invalid FIAT_RATES_JSON: malformed JSON; using built-in static reference rates')
    return builtInRateTable()
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn('ignoring invalid FIAT_RATES_JSON: expected a JSON object; using built-in static reference rates')
    return builtInRateTable()
  }

  const candidate = parsed as { asOf?: unknown; rates?: unknown }
  if (typeof candidate.asOf !== 'string') {
    log.warn('ignoring invalid FIAT_RATES_JSON: asOf must be an ISO timestamp string; using built-in static reference rates')
    return builtInRateTable()
  }
  const asOfMs = Date.parse(candidate.asOf)
  if (!Number.isFinite(asOfMs)) {
    log.warn({ asOf: candidate.asOf }, 'ignoring invalid FIAT_RATES_JSON: invalid asOf timestamp; using built-in static reference rates')
    return builtInRateTable()
  }

  if (!candidate.rates || typeof candidate.rates !== 'object' || Array.isArray(candidate.rates)) {
    log.warn('ignoring invalid FIAT_RATES_JSON: rates must be a currency-to-number map; using built-in static reference rates')
    return builtInRateTable()
  }

  const entries = Object.entries(candidate.rates as Record<string, unknown>)
  if (entries.length === 0) {
    log.warn('ignoring invalid FIAT_RATES_JSON: rates map is empty; using built-in static reference rates')
    return builtInRateTable()
  }

  const normalizedRates: Record<string, number> = {}
  for (const [code, value] of entries) {
    const upper = code.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(upper)) {
      log.warn({ currency: code }, 'ignoring invalid FIAT_RATES_JSON: currency codes must be 3 letters; using built-in static reference rates')
      return builtInRateTable()
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      log.warn({ currency: code, value }, 'ignoring invalid FIAT_RATES_JSON: rates must be finite positive numbers; using built-in static reference rates')
      return builtInRateTable()
    }
    normalizedRates[upper] = value
  }

  return {
    asOf: new Date(asOfMs).toISOString(),
    asOfMs,
    rates: normalizedRates,
    currencies: Object.keys(normalizedRates),
  }
}

/**
 * Lookback window for the dollar leg, in minutes: 24 hours.
 *
 * `usdPriceOf` defaults to a 5-minute window for its fresher consumers
 * (oracle comparison); this endpoint has always quoted a 24h VWAP, so the
 * window is passed explicitly to keep that behaviour. What changed in the
 * move to the shared helper is *which* pair prices the asset — the helper
 * picks it from configuration (issuer-aware, deterministic) instead of this
 * route running its own code-only, highest-volume SQL.
 */
const FIAT_USD_PRICE_WINDOW_MINUTES = 1440

export async function registerFiatRoutes(app: FastifyInstance) {
  const rateTable = resolveFiatRateTable()

  // GET /price/:asset/fiat?currency=NGN (#290)
  app.get<{
    Params: { asset: string }
    Querystring: { currency?: string }
  }>('/price/:asset/fiat', { config: { public: true } }, async (req, reply) => {
    const asset = normalizeAssetCode(req.params.asset)
    const currencyStr = (req.query.currency ?? 'USD').toUpperCase()

    if (!Object.prototype.hasOwnProperty.call(rateTable.rates, currencyStr)) {
      return reply.status(400).send({
        ...apiError('invalid_parameter', `Unsupported currency: ${currencyStr}. Supported currencies: ${rateTable.currencies.join(', ')}`),
        supportedCurrencies: rateTable.currencies,
        fiatRatesAsOf: rateTable.asOf,
      })
    }
    const network = req.network ?? activeNetwork

    // Price the dollar leg with the shared helper (`src/pricing/usdPrice.ts`)
    // — the same code the oracle comparison uses — instead of a private
    // lookup: the helper resolves the asset issuer-aware from configuration,
    // refuses ambiguous bare codes, and picks the watched USD-peg pair
    // deterministically. The raw parameter goes through `parseAssetRef`
    // exactly as the helper's other consumers pass it; a bare `native` is
    // spelled `XLM` first because that is the form the helper understands
    // (`XLM:native` parses natively). Malformed input falls back to the
    // bare-code ref, mirroring `oracleComparison`, and resolves to unknown.
    const rawAsset = req.params.asset.trim()
    const ref = parseAssetRef(rawAsset.toLowerCase() === 'native' ? 'XLM' : rawAsset) ?? { code: asset }

    let usd: Awaited<ReturnType<typeof usdPriceOf>>
    try {
      usd = await usdPriceOf(ref, network, FIAT_USD_PRICE_WINDOW_MINUTES)
    } catch {
      // The database failed: that is an upstream problem, not a missing
      // price, and it must never be papered over with an invented number.
      return reply
        .status(503)
        .send(apiError('upstream_unavailable', 'Price database unavailable'))
    }

    let baseUsdPrice: number | null = null
    let usdPair: string | null = null
    let usdSource: string | null = null
    let priceTimestamp: string | null = null

    // `usdPriceOf` keeps the exact Postgres numeric as a decimal string;
    // this response shape is numeric, so narrow once here at the edge.
    const helperPrice = usd.price != null ? parseFloat(usd.price) : NaN
    if (usd.status === 'unknown' || !Number.isFinite(helperPrice) || helperPrice <= 0) {
      return reply
        .status(404)
        .send(apiError('unknown_pair', `No dollar price available for ${asset}: no watched pair against a configured USD peg`))
    }

    if (usd.status === 'pegged') {
      // The asset is itself a configured dollar peg: it sits at the peg
      // price, no pair is involved, and the source says exactly that.
      //
      // The peg is a convention, not an observation, so it carries no price
      // timestamp: `priceAgeSeconds` stays null instead of claiming age 0
      // for a price nobody just observed — a depeg must not read as fresh.
      // The helper's pegged path never touches the database, but a depeg
      // would be invisible exactly when the price database is down, so the
      // peg is only served while the database answers, matching the 503
      // above.
      try {
        await pgPool.query('SELECT 1')
      } catch {
        return reply
          .status(503)
          .send(apiError('upstream_unavailable', 'Price database unavailable'))
      }
      baseUsdPrice = helperPrice
      usdSource = 'stablecoin_peg'
    } else {
      baseUsdPrice = helperPrice
      usdPair = usd.pair
      // The source names the venue that actually produced the price points
      // when exactly one did. A VWAP blended from several venues is a Lens
      // computation, so it names that instead of crediting one venue.
      usdSource = usd.venues.length === 1 ? usd.venues[0] : 'lens_vwap'
      priceTimestamp = usd.lastSeen
    }

    const fiatPerUsd = rateTable.rates[currencyStr]
    const priceInFiat = parseFloat((baseUsdPrice * fiatPerUsd).toFixed(4))
    const rateAgeSeconds = Math.max(0, Math.round((Date.now() - rateTable.asOfMs) / 1000))
    const isStale = rateAgeSeconds > FIAT_STALE_THRESHOLD_SECONDS
    const priceAgeSeconds =
      priceTimestamp != null
        ? Math.max(0, Math.round((Date.now() - new Date(priceTimestamp).getTime()) / 1000))
        : null

    return {
      asset,
      currency: currencyStr,
      priceInFiat,
      baseUsdPrice,
      fiatPerUsd,
      pair: usdPair,
      priceTimestamp,
      priceAgeSeconds,
      crossLegs: [
        {
          from: asset,
          to: 'USD',
          rate: baseUsdPrice,
          source: usdSource,
          pair: usdPair,
        },
        {
          from: 'USD',
          to: currencyStr,
          rate: fiatPerUsd,
          source: 'static_reference',
          asOf: rateTable.asOf,
        },
      ],
      supportedCurrencies: rateTable.currencies,
      fiatRatesAsOf: rateTable.asOf,
      rateSource: 'static_reference',
      rateTimestamp: rateTable.asOf,
      rateAgeSeconds,
      stale: isStale,
    }
  })
}
