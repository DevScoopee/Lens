import { Queue, Worker } from 'bullmq'
// Retention is deliberate long work: longRunningDb runs each statement with
// DB_LONG_RUNNING_STATEMENT_TIMEOUT_MS (default: no limit) instead of the
// pool-wide DB_STATEMENT_TIMEOUT_MS that guards request traffic.
import { longRunningDb } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getEnabledNetworks } from '../network/enabledNetworks'
import { createLogger } from '../logger'
import { runJob, recordJobRowsDeleted } from './jobMetrics'
import { scheduleRetentionJob } from './scheduleRetentionJob'

const log = createLogger('job:rate-retention')

const QUEUE_NAME = `${activeNetwork}:rate-retention`

/** Lending rates older than this many days are pruned by the retention job. */
export const RATE_RETENTION_DAYS = 30
/** Maximum rows removed by one database statement during a retention run. */
export const RATE_PRUNE_BATCH_SIZE = Number(process.env.RATE_PRUNE_BATCH_SIZE ?? 1_000)

export interface RatePruneProgress {
  network: NetworkName
  batch: number
  batchRows: number
  totalPruned: number
}

function redisConnection() {
  const url = process.env.REDIS_URL
  if (url) return { url }
  return { host: 'localhost', port: 6379 }
}

export function createRateRetentionQueue() {
  // One attempt, pinned: BullMQ's default is already 1, but a failed hourly
  // run must be stored as failed, not retried forever — the next repeat
  // fires on schedule. See src/jobs/jobMetrics.ts.
  return new Queue(QUEUE_NAME, {
    connection: redisConnection(),
    defaultJobOptions: { attempts: 1 },
  })
}

/**
 * Deletes one network's old lending_rates rows in bounded batches. Locked
 * rows are skipped so concurrent retention workers can make progress without
 * contending for the same batch. Returns the total number of rows pruned.
 */
export async function pruneOldRates(
  retentionDays: number = RATE_RETENTION_DAYS,
  network: NetworkName = activeNetwork,
  batchSize: number = RATE_PRUNE_BATCH_SIZE,
  onProgress?: (progress: RatePruneProgress) => void
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('Rate prune batch size must be a positive integer')
  }

  let totalPruned = 0
  let batchNumber = 0

  while (true) {
    const result = await longRunningDb.query(
      `WITH batch AS (
         SELECT ctid
         FROM lending_rates
         WHERE network = $1 AND timestamp < NOW() - ($2 || ' days')::interval
         ORDER BY timestamp
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM lending_rates AS rates
       USING batch
       WHERE rates.ctid = batch.ctid`,
      [network, retentionDays, batchSize]
    )
    const pruned = result.rowCount ?? 0
    if (pruned === 0) break

    totalPruned += pruned
    batchNumber += 1
    recordJobRowsDeleted('rate-retention', network, pruned)
    log.info({ network, batch: batchNumber, batchRows: pruned, totalPruned }, 'pruned lending rate batch')
    onProgress?.({ network, batch: batchNumber, batchRows: pruned, totalPruned })

    // Give other jobs and requests a chance to run between database batches.
    await new Promise<void>(resolve => setImmediate(resolve))
  }

  return totalPruned
}

/**
 * Prunes every network in `getEnabledNetworks()` and returns the pruned row
 * count per network.
 *
 * Single-flight: the boot pass and the immediate scheduled run would otherwise
 * drain the same table at once. A second caller joins the run in progress.
 */
let pruneInFlight: Promise<Partial<Record<NetworkName, number>>> | null = null

export function pruneAllRateNetworks(
  retentionDays: number = RATE_RETENTION_DAYS
): Promise<Partial<Record<NetworkName, number>>> {
  if (pruneInFlight) return pruneInFlight

  pruneInFlight = pruneAllRateNetworksOnce(retentionDays).finally(() => {
    pruneInFlight = null
  })
  return pruneInFlight
}

async function pruneAllRateNetworksOnce(
  retentionDays: number
): Promise<Partial<Record<NetworkName, number>>> {
  const counts: Partial<Record<NetworkName, number>> = {}
  const errors: Error[] = []
  for (const network of getEnabledNetworks()) {
    try {
      // Recorded per network, here, so both the queue worker below and the
      // in-process fallback timer in src/index.ts (safeRatePrune) report the
      // same run — wrapping in either caller would double-count it.
      counts[network] = await runJob('rate-retention', network, () =>
        pruneOldRates(retentionDays, network)
      )
    } catch (err) {
      errors.push(new Error(`${network}: ${(err as Error).message}`))
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map(e => e.message).join('; '))
  }
  return counts
}

export function startRateRetentionWorker() {
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      // No try/catch: runJob() inside pruneAllRateNetworks() already records
      // the failure per network, and this handler must reject so BullMQ
      // stores the job as failed (worker.on('failed') below can then fire).
      const counts = await pruneAllRateNetworks()
      for (const [network, pruned] of Object.entries(counts)) {
        if (pruned > 0) log.info({ network, pruned, retentionDays: RATE_RETENTION_DAYS }, 'pruned old lending rates')
      }
    },
    { connection: redisConnection(), concurrency: 1 }
  )

  worker.on('failed', (_job, err) => {
    log.error({ err }, 'lending rate retention job failed')
  })

  return worker
}

/** Schedules the rate retention prune to run hourly (and once on startup). */
export async function scheduleRateRetention(queue: Queue) {
  await scheduleRetentionJob(queue, { jobName: 'prune', jobId: 'rate-retention:prune' })
}
