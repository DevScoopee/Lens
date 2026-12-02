import type { FastifyInstance } from 'fastify'
import { randomBytes } from 'crypto'
import { prisma } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { resolveNetworkName } from '../middleware/network'
import { apiError } from '../errors'
import { findWatchedPair } from '../utils/watchedPair'

function isValidHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:'
  } catch {
    return false
  }
}

function parseAssetInput(a: string): { code: string; issuer: string | null } | null {
  if (typeof a !== 'string' || !a.trim()) return null
  if (a.toLowerCase() === 'native') return { code: 'XLM', issuer: null }
  const parts = a.split(':')
  if (parts.length > 2) return null
  const code = (parts[0] ?? '').trim().toUpperCase()
  if (!code || code.length > 12) return null
  const issuer = parts[1] !== undefined ? parts[1].trim() : null
  if (issuer !== null) {
    if (!issuer || issuer.toLowerCase() === 'native') {
      return { code, issuer: null }
    }
    // Stellar public key check: 56 chars G...
    if (!/^G[A-Z2-7]{55}$/.test(issuer)) return null
  }
  return { code, issuer }
}

export async function registerWebhookRoutes(app: FastifyInstance) {
  // POST /webhooks — subscribe to a price threshold event
  app.post<{
    Body: { url: string; assetA: string; assetB: string; threshold: number; direction: string; network?: string }
  }>('/webhooks', { config: { scope: 'subscribe' } }, async (req, reply) => {
    const { url, assetA, assetB, threshold, direction, network: bodyNetwork } = req.body ?? {}

    if (!url || !isValidHttpsUrl(url)) {
      return reply.status(400).send(apiError('invalid_parameter', 'url must be a valid HTTPS URL'))
    }
    if (!assetA || typeof assetA !== 'string') {
      return reply.status(400).send(apiError('missing_parameter', 'assetA is required'))
    }
    if (!assetB || typeof assetB !== 'string') {
      return reply.status(400).send(apiError('missing_parameter', 'assetB is required'))
    }
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0) {
      return reply.status(400).send(apiError('invalid_parameter', 'threshold must be a positive number'))
    }
    if (direction !== 'above' && direction !== 'below') {
      return reply.status(400).send(apiError('invalid_parameter', 'direction must be "above" or "below"'))
    }

    let targetNetwork: NetworkName = req.network ?? activeNetwork
    if (bodyNetwork !== undefined) {
      const resolved = resolveNetworkName(bodyNetwork)
      if (!resolved.ok) {
        return reply.status(400).send(apiError('bad_network', resolved.error))
      }
      targetNetwork = resolved.network
    }

    const parsedA = parseAssetInput(assetA)
    if (!parsedA) {
      return reply.status(400).send(apiError('invalid_parameter', `Invalid assetA: "${assetA}"`))
    }
    const parsedB = parseAssetInput(assetB)
    if (!parsedB) {
      return reply.status(400).send(apiError('invalid_parameter', `Invalid assetB: "${assetB}"`))
    }

    const pair = findWatchedPair(assetA, assetB, targetNetwork)
    if (!pair) {
      return reply.status(404).send(apiError('unwatched_pair', `Pair ${assetA}/${assetB} not watched on ${targetNetwork}`))
    }

    // Determine orientation: does input assetA match pair.assetA?
    const matchA =
      parsedA.code === pair.assetA.code &&
      (!parsedA.issuer || !pair.assetA.issuer || parsedA.issuer === pair.assetA.issuer)

    const isReversed = !matchA
    const storedA = pair.assetA.code
    const storedB = pair.assetB.code
    const storedAIssuer = pair.assetA.issuer ?? null
    const storedBIssuer = pair.assetB.issuer ?? null
    const storedThreshold = isReversed ? 1 / threshold : threshold
    const storedDirection = isReversed ? (direction === 'above' ? 'below' : 'above') : direction

    const secret = randomBytes(32).toString('hex')

    const webhook = await prisma.webhook.create({
      data: {
        network: targetNetwork,
        url,
        assetA: storedA,
        assetAIssuer: storedAIssuer,
        assetB: storedB,
        assetBIssuer: storedBIssuer,
        threshold: storedThreshold,
        direction: storedDirection,
        secret,
      },
    })

    return reply.status(201).send({
      id: webhook.id,
      secret: webhook.secret,
      assetA: storedA,
      assetB: storedB,
      network: targetNetwork,
      threshold: storedThreshold,
      direction: storedDirection,
    })
  })

  // DELETE /webhooks/:id — unsubscribe
  app.delete<{ Params: { id: string } }>('/webhooks/:id', { config: { scope: 'subscribe' } }, async (req, reply) => {
    const { id } = req.params

    try {
      await prisma.webhook.delete({ where: { id } })
    } catch (err: any) {
      // P2025 = record not found — idempotent, treat as success
      if (err?.code !== 'P2025') throw err
    }

    return reply.status(204).send()
  })
}
