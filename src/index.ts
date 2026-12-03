import 'dotenv/config'
import Fastify from 'fastify'

if (!process.env.DIRECT_DATABASE_URL && process.env.DATABASE_URL) {
  process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL
}
import { installProcessErrorHandlers } from './processErrorHandlers'
import { config, getNetworkConfig, type NetworkName } from './config'
import { getEnabledNetworks } from './network/enabledNetworks'
import { createLogger } from './logger'
import { redis } from './redis'
import { connectAndReportTimeLimits, pgPool } from './db'
import { assertSchemaValid } from './db/schemaVerify'
import { applyMigrations } from './db/migrate'
import { buildApp } from './app'
import { fanOutManager } from './ws/fanout'

import { venueAdapters, getEnabledAdapters, startVenueAdapter, startBlendIngester } from './ingest/venues'
import { startSnapshotIngester } from './ingest/snapshot'
import { createAggregateQueue, startAggregateWorker, scheduleAggregateRefresh } from './jobs/aggregateRefresh'
import { createSnapshotRetentionQueue, startSnapshotRetentionWorker, scheduleSnapshotRetention, pruneAllNetworks, SNAPSHOT_RETENTION_DAYS } from './jobs/snapshotRetention'
import { createVenueReconciliationQueue, startVenueReconciliationWorker, scheduleVenueReconciliation, startInProcessVenueReconciliation } from './jobs/venueReconciliation'
import { createRateRetentionQueue, startRateRetentionWorker, scheduleRateRetention, pruneAllRateNetworks, RATE_RETENTION_DAYS } from './jobs/lendingRateRetention'
import { createAuditRetentionQueue, startAuditRetentionWorker, scheduleAuditRetention, pruneAllAuditTables, AUDIT_TABLES } from './jobs/auditRetention'
import { POOL_SNAPSHOT_RETENTION_ENABLED, poolSnapshotRetentionJob } from './jobs/poolSnapshotRetention'
import { startScheduledJob } from './jobs/scheduledJob'
import {
  createPricePointsPartitionQueue,
  startPricePointsPartitionWorker,
  schedulePricePointsPartitionMaintenance,
  runPricePointsMaintenance,
  ensureTodaysPricePointsPartition,
  PRICE_POINTS_RETENTION_DAYS,
} from './jobs/pricePointsPartitionJob'
import { loadPersistedPairs, getActivePairs } from './pairsRegistry'
import { startAlertEvaluator } from './alerts/evaluator'
import { markHealthy, recordCrash } from './ingester/restart'
import { markBootComplete } from './health'
import { startSep40Publisher } from './publish/publisher'
import { setRetentionPath } from './jobs/retentionStatus'

const log = createLogger('startup')

// The house logger, not a throwaway Fastify instance built only to borrow one:
// buildLogger pipes every line through redactSecrets, and a fatal handler that
// prints an unredacted error is the one place that matters most — a crash log
// is exactly where a connection string or an API key tends to surface.
installProcessErrorHandlers(log)


async function main() {
  // ── Ensure DB schema is up-to-date ────────────────────────────────────────
  // #233: apply committed, reviewable migrations — never `db push`. `migrate
  // deploy` only runs migrations already in prisma/migrations and fails loudly
  // if the DB is ahead of them, instead of silently diffing the live schema and
  // applying whatever it decides. See docs/database-migrations.md.
  //
  // Every database Lens has today was made by `db push`, so it carries the
  // schema with no migration history and `migrate deploy` alone would collide
  // with its own baseline — a crash loop, since this function exits(1). The
  // one-time adoption is in applyMigrations(); see src/db/migrate.ts.
  log.info('applying committed database migrations')
  await applyMigrations({ db: pgPool, warn: (context, message) => log.warn(context, message) })
  log.info('database ready')

  // ── Connect dependencies ──────────────────────────────────────────────────
  // Redis is a cache and a job broker, not a source of truth: reads fall back
  // to Postgres (see getCachedPrice), writes are best-effort, and all three
  // background workers below are already registered inside their own try/catch
  // for exactly this case. Connecting eagerly is still worth doing so a
  // healthy deploy fails fast and loudly if the URL is wrong — but letting the
  // rejection escape turned a dead cache into a dead API, and the process
  // exited before ever reaching app.listen(). Prices stay served from the
  // database, uncached, until Redis comes back.
  try {
    await redis.connect()
    log.info('redis connected')
  } catch (err) {
    log.warn({ err }, 'redis unavailable, continuing without cache')
  }

  // Throws if Postgres is unreachable (fatal, as before). Reading back the
  // session time limits only ever warns — see connectAndReportTimeLimits.
  try {
    await connectAndReportTimeLimits()
  } catch (err) {
    log.error({ err }, 'postgresql unreachable')
    throw err
  }
  log.info('postgresql connected')

  // Verify database schema matches expected tables and columns (#352)
  const schemaResult = await assertSchemaValid()
  log.info(
    {
      valid: schemaResult.valid,
      missingTables: schemaResult.missingTables.length,
      missingColumns: schemaResult.missingColumns.length,
    },
    schemaResult.valid ? 'database schema verified' : 'database core schema verified with non-core warnings',
  )

  // ── Load persisted runtime pairs ──────────────────────────────────────────
  await loadPersistedPairs()

  // ── Fastify API server ────────────────────────────────────────────────────
  // All plugin and route wiring lives in buildApp() (src/app.ts) so tests can
  // boot the exact same route surface without the connections and background
  // workers started below.
  const app = await buildApp()

  await app.listen({ port: config.api.port, host: config.api.host })
  log.info({ url: `http://${config.api.host}:${config.api.port}` }, 'API listening')
  log.info({ url: `http://localhost:${config.api.port}/graphiql` }, 'GraphiQL available')

  // ── WebSocket fan-out (non-blocking — requires Redis for multi-instance) ─
  try {
    await fanOutManager.initialize()
    log.info('websocket fan-out manager initialized')
  } catch (err) {
    log.warn({ err }, 'websocket fan-out init skipped')
  }

  // ── Aggregate refresh worker (non-blocking — requires Redis) ─────────────
  // BullMQ opens its own ioredis connections, separate from ./redis and
  // without our error handler on them. If scheduling fails they are still
  // live, reconnecting forever and logging "[ioredis] Unhandled error event"
  // on every attempt — so close whatever got created before giving up.
  //
  // One queue + worker per enabled network: a single pair of them would only
  // ever write price_aggregates for whichever network it was pinned to, and
  // /price/*/history and /screener would stay empty for the other.
  {
    const started: NetworkName[] = []
    for (const network of getEnabledNetworks()) {
      let queue: ReturnType<typeof createAggregateQueue> | undefined
      let worker: ReturnType<typeof startAggregateWorker> | undefined
      try {
        queue = createAggregateQueue(network)
        worker = startAggregateWorker(network)
        await scheduleAggregateRefresh(queue, network)
        started.push(network)
      } catch (err) {
        log.warn({ network, err }, 'aggregate refresh worker skipped (redis unavailable)')
        await Promise.allSettled([queue?.close(), worker?.close()])
      }
    }
    if (started.length > 0) {
      log.info({ networks: started }, 'aggregate refresh worker started')
    }
  }

  // ── Snapshot retention ────────────────────────────────────────────────────
  // price_snapshots is append-only and unbounded, so pruning it is a data
  // lifecycle concern, not a caching one. BullMQ is only how the prune gets
  // scheduled — losing Redis must not mean losing retention, because the
  // failure is silent and the bill arrives as a full disk weeks later.
  //
  // So: prune once here, unconditionally, then try to install the hourly
  // schedule. If Redis is away, fall back to a plain timer that does the same
  // work in-process.
  const safePrune = async () => {
    // This fallback run is metered the same way as the queue worker:
    // pruneAllNetworks() records each network's run through runJob()
    // (src/jobs/jobMetrics.ts), so no second wrapper here — it would
    // double-count. The catch stays because a timer has no BullMQ to
    // report the failure to; the run is already counted as a failure.
    try {
      const counts = await pruneAllNetworks()
      for (const [network, pruned] of Object.entries(counts)) {
        if (pruned > 0) {
          log.info({ network, pruned, retentionDays: SNAPSHOT_RETENTION_DAYS }, 'pruned snapshots older than retention window')
        }
      }
    } catch (err) {
      log.error({ err }, 'snapshot prune failed')
    }
  }

  // Backgrounded: after an outage this can drain millions of rows, and none of
  // that work is needed before ingesters start writing prices again. safePrune
  // catches and logs its own failures, so it cannot reject unhandled.
  void safePrune()

  {
    let fallbackTimer: NodeJS.Timeout | undefined
    let recoveryTimer: NodeJS.Timeout | undefined

    const startQueueRetention = async () => {
      await redis.ping()
      const queue = createSnapshotRetentionQueue()
      const worker = startSnapshotRetentionWorker()
      try {
        await scheduleSnapshotRetention(queue)
        if (fallbackTimer) clearInterval(fallbackTimer)
        fallbackTimer = undefined
        if (recoveryTimer) clearInterval(recoveryTimer)
        recoveryTimer = undefined
        setRetentionPath('redis_queue')
        // Logged here rather than at the call site so it covers both the boot
        // attempt and a later recovery: a service that quietly climbed back
        // onto the queue after an outage is otherwise only visible in a metric.
        log.info('snapshot retention worker started')
        return true
      } catch (err) {
        await Promise.allSettled([queue.close(), worker.close()])
        throw err
      }
    }

    try {
      await startQueueRetention()
    } catch (err) {
      log.warn({ err }, 'snapshot retention worker unavailable; using hourly in-process prune')
      setRetentionPath('in_process')
      // The SQL prune uses FOR UPDATE SKIP LOCKED, so multiple instances can
      // safely prune disjoint batches if they briefly overlap.
      fallbackTimer = setInterval(() => { void safePrune() }, 60 * 60 * 1000)
      fallbackTimer.unref()
      recoveryTimer = setInterval(() => {
        void startQueueRetention().catch(() => { /* remain on the visible fallback path */ })
      }, 30 * 1000)
      recoveryTimer.unref()
    }
  }

  // ── Venue dispersion reconciliation ───────────────────────────────────────
  // Periodically computes per-pair cross-venue dispersion, stores reconciliation
  // history, and alerts if dispersion exceeds threshold.
  {
    for (const network of getEnabledNetworks()) {
      let reconQueue: ReturnType<typeof createVenueReconciliationQueue> | undefined
      let reconWorker: ReturnType<typeof startVenueReconciliationWorker> | undefined
      try {
        reconQueue = createVenueReconciliationQueue(network)
        reconWorker = startVenueReconciliationWorker(network)
        await scheduleVenueReconciliation(reconQueue, network)
        log.info({ network }, 'venue reconciliation worker started')
      } catch (err) {
        log.warn({ err, network }, 'venue reconciliation worker unavailable; falling back to in-process timer')
        await Promise.allSettled([reconQueue?.close(), reconWorker?.close()])
        startInProcessVenueReconciliation(network)
      }
    }
  }

  // ── Lending rate retention ────────────────────────────────────────────────
  const safeRatePrune = async () => {
    // Metered per network inside pruneAllRateNetworks() (src/jobs/jobMetrics.ts),
    // exactly as for the queue worker — no second wrapper here, it would
    // double-count. The catch stays because a timer has no BullMQ to
    // report the failure to; the run is already counted as a failure.
    try {
      const counts = await pruneAllRateNetworks()
      for (const [network, pruned] of Object.entries(counts)) {
        if (pruned > 0) {
          log.info({ network, pruned, retentionDays: RATE_RETENTION_DAYS }, 'pruned old lending rates')
        }
      }
    } catch (err) {
      log.error({ err }, 'lending rate prune failed')
    }
  }

  // Backgrounded for the same reason as the snapshot prune above.
  void safeRatePrune()

  {
    let rateRetentionQueue: ReturnType<typeof createRateRetentionQueue> | undefined
    let rateRetentionWorker: ReturnType<typeof startRateRetentionWorker> | undefined
    try {
      rateRetentionQueue = createRateRetentionQueue()
      rateRetentionWorker = startRateRetentionWorker()
      await scheduleRateRetention(rateRetentionQueue)
      log.info('lending rate retention worker started')
    } catch (err) {
      log.warn({ err }, 'lending rate retention worker unavailable; falling back to hourly in-process prune')
      await Promise.allSettled([rateRetentionQueue?.close(), rateRetentionWorker?.close()])
      setInterval(() => { void safeRatePrune() }, 60 * 60 * 1000).unref()
    }
  }

  // ── Audit table retention ───────────────────────────────────────────────
  // venue_dispersions, quarantined_price_points and oracle_publications are
  // append-only audit records with writers but, until now, no clean-up. Like
  // the other retention jobs the prune runs once at boot and then on the
  // BullMQ schedule — losing Redis must not mean losing retention, so fall
  // back to a plain hourly in-process timer when the queue is unavailable.
  // Unlike the other jobs the boot prune is NOT awaited: a cold prune works
  // through three audit tables pair by pair with pauses between batches and
  // can take a long time on a large backlog, and boot must not wait on it.
  // safeAuditPrune catches its own errors, so the floating promise is safe.
  const safeAuditPrune = async () => {
    try {
      const counts = await pruneAllAuditTables()
      for (const config of AUDIT_TABLES) {
        for (const [network, pruned] of Object.entries(counts[config.table])) {
          if (pruned > 0) {
            log.info({ table: config.table, network, pruned, retentionDays: config.retentionDays }, 'pruned audit rows older than retention window')
          }
        }
      }
    } catch (err) {
      log.error({ err }, 'audit prune failed')
    }
  }

  void safeAuditPrune()

  {
    let auditRetentionQueue: ReturnType<typeof createAuditRetentionQueue> | undefined
    let auditRetentionWorker: ReturnType<typeof startAuditRetentionWorker> | undefined
    try {
      auditRetentionQueue = createAuditRetentionQueue()
      auditRetentionWorker = startAuditRetentionWorker()
      await scheduleAuditRetention(auditRetentionQueue)
      log.info('audit retention worker started')
    } catch (err) {
      log.warn({ err }, 'audit retention worker unavailable; falling back to hourly in-process prune')
      await Promise.allSettled([auditRetentionQueue?.close(), auditRetentionWorker?.close()])
      setInterval(() => { void safeAuditPrune() }, 60 * 60 * 1000).unref()
    }
  }

  // ── Pool snapshot retention (opt-in) ──────────────────────────────────────
  // Off unless POOL_SNAPSHOT_RETENTION_ENABLED=true: the prune deletes rows,
  // cannot be undone, and pool_snapshots has never been pruned before (#689).
  //
  // Not awaited: startup must not wait on a prune or on Redis. The first run
  // is delayed, and each run drains in paused, capped batches, so a large
  // backlog is worked off over several hourly runs in the background while
  // the ingesters start and /ready goes healthy as usual.
  if (POOL_SNAPSHOT_RETENTION_ENABLED) {
    void startScheduledJob(poolSnapshotRetentionJob).catch(err => {
      log.error({ err }, 'pool snapshot retention could not be scheduled')
    })
  } else {
    log.info('pool snapshot retention disabled; set POOL_SNAPSHOT_RETENTION_ENABLED=true to prune pool_snapshots')
  }

  // ── Price points partition maintenance & retention ────────────────────────
  // price_points is range-partitioned by timestamp. We pre-create future partitions
  // ahead of need so ingesters never fail on unmapped timestamp ranges. Dropping
  // expired partitions is opt-in via PRICE_POINTS_DROP_EXPIRED=true (default: off)
  // to safeguard raw historical records until rollups are complete (#231).
  const safeMaintainPartitions = async () => {
    // Metered inside runPricePointsMaintenance() (src/jobs/jobMetrics.ts),
    // exactly as for the queue worker — no second wrapper here, it would
    // double-count. The catch stays because a timer has no BullMQ to
    // report the failure to; the run is already counted as a failure.
    try {
      const result = await runPricePointsMaintenance()
      if (result.created.length > 0) {
        log.info({ count: result.created.length }, 'pre-created price_points partitions')
      }
      if (result.dropped.length > 0) {
        log.info(
          { count: result.dropped.length, retentionDays: PRICE_POINTS_RETENTION_DAYS },
          'dropped expired price_points partitions',
        )
      }
    } catch (err) {
      log.error({ err }, 'price_points partition maintenance failed')
    }
  }

  // Partition availability is the exception: an ingester cannot write a
  // timestamp with no partition, so today's partition is ensured here, before
  // the ingesters start. The call is time-bounded internally; the rest of the
  // maintenance window (future partitions, expired drops) is background work.
  await ensureTodaysPricePointsPartition()
  void safeMaintainPartitions()

  {
    let partitionQueue: ReturnType<typeof createPricePointsPartitionQueue> | undefined
    let partitionWorker: ReturnType<typeof startPricePointsPartitionWorker> | undefined
    try {
      partitionQueue = createPricePointsPartitionQueue()
      partitionWorker = startPricePointsPartitionWorker()
      await schedulePricePointsPartitionMaintenance(partitionQueue)
      log.info('price_points partition worker started')
    } catch (err) {
      log.warn({ err }, 'price_points partition worker unavailable; falling back to hourly in-process maintenance')
      await Promise.allSettled([partitionQueue?.close(), partitionWorker?.close()])
      setInterval(() => { void safeMaintainPartitions() }, 60 * 60 * 1000).unref()
    }
  }

  // ── Ingesters (run in background — infinite loops) ────────────────────────

  // Each ingester is independently fault-isolated via restartIngester, keyed by
  // the (venue, network) pair: a crash in, say, the Soroswap ingester on
  // mainnet only restarts that one instance and cannot affect SDEX/AMM or the
  // ingesters running on testnet.
  //
  // A crash-looping ingester must not be invisible: restarts are counted, the
  // delay grows exponentially up to a ceiling, and the last crash is recorded
  // so /status can surface it. A sustained healthy run resets the backoff so a
  // one-off blip does not permanently slow restarts.
  const INGESTER_RESTART_BASE_MS = 10_000
  const INGESTER_RESTART_MAX_MS = 5 * 60_000
  const INGESTER_HEALTHY_RESET_MS = 5 * 60_000

  const restartIngester = (name: string, network: NetworkName, fn: () => Promise<void>) => {
    let healthyTimer: NodeJS.Timeout | undefined

    const run = () => {
      fn().then(() => {
        // fn() resolving means the ingester ran to completion rather than
        // looping forever. Treat that as healthy and reset the backoff.
        if (healthyTimer) clearTimeout(healthyTimer)
        markHealthy(name, network)
      }).catch(err => {
        if (healthyTimer) clearTimeout(healthyTimer)
        const state = recordCrash(name, network, err)

        const delay = Math.min(
          INGESTER_RESTART_BASE_MS * 2 ** (state.failures - 1),
          INGESTER_RESTART_MAX_MS,
        )
        log.error(
          { err, ingester: name, network, failures: state.failures, delayMs: delay },
          'ingester crashed, restarting after backoff',
        )
        setTimeout(run, delay)
      })

      // If the ingester stays up past the healthy threshold, reset the
      // backoff even though fn() has not resolved (infinite loops never do).
      healthyTimer = setTimeout(() => markHealthy(name, network), INGESTER_HEALTHY_RESET_MS)
      healthyTimer.unref()
    }

    run()
  }

  const enabledNetworks = getEnabledNetworks()
  log.info({ networks: enabledNetworks }, 'starting ingesters')
  for (const network of enabledNetworks) {
    for (const adapter of getEnabledAdapters(network)) {
      restartIngester(adapter.name, network, () => startVenueAdapter(adapter, network))
    }
    restartIngester('Snapshot', network, () => startSnapshotIngester(network))
    restartIngester('Blend', network, () => startBlendIngester(network))

    // The publisher is the one loop in this process that writes to a chain, so
    // it is started on its own per-network switch rather than alongside the
    // readers: an operator who has deployed a feed but has not put a key in the
    // environment gets an explicit "not started", not a crash loop. Same fault
    // isolation as every ingester above.
    if (getNetworkConfig(network).publisher.enabled) {
      restartIngester('SEP-40 Publisher', network, () => startSep40Publisher(network))
    } else {
      log.info({ network }, 'SEP-40 publication disabled; publisher not started')
    }

    // #775: threshold webhooks are checked against the pair's aggregate price
    // — the value /price serves — once per network on a short timer. Venue
    // ticks no longer dispatch alerts, so one market move cannot fire one
    // alert per venue, and two pools of a pair on either side of a threshold
    // cannot fire on every poll. Its durable state is the per-(pair, network)
    // previous price in `alert_price_states`, so a restart neither loses nor
    // invents a crossing.
    startAlertEvaluator(network)
  }

  for (const network of enabledNetworks) {
    const pairs = getActivePairs(network)
    log.info(
      { network, count: pairs.length, pairs: pairs.map(p => p.pairKey) },
      'watching pairs'
    )
  }

  // ── Ready ──────────────────────────────────────────────────────────────────
  // Last, and only once every ingester above is running. `app.listen()` happens
  // part-way through this function, so between listening and here the process
  // accepts requests it cannot yet answer correctly. `/ready` stays unhealthy
  // until this line, which is what keeps a starting instance out of the load
  // balancer without making `/live` fail (a starting process should be held out
  // of rotation, not killed).
  markBootComplete()
}

main().catch(err => {
  log.error({ err }, 'fatal startup error')
  process.exit(1)
})
