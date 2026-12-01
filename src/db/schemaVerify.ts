import { Prisma } from '@prisma/client'
import type { Pool } from 'pg'
import { pgPool } from '../db'
import { createLogger } from '../logger'
import { schema_missing_entities } from '../metrics'

const log = createLogger('schema-verify')

/**
 * Explicit 28-column fatal set from `main`. Only missing one of these tables or
 * columns stops startup; any other missing column (including nullable or
 * newer columns on a core table) logs a warning instead so an adopted database
 * does not crash-loop at boot.
 */
export const FATAL_COLUMNS: Record<string, ReadonlySet<string>> = {
  price_points: new Set(['id', 'network', 'asset_a', 'asset_b', 'pair_key', 'source', 'price', 'timestamp']),
  pool_snapshots: new Set(['id', 'network', 'pool_id', 'asset_a', 'asset_b', 'spot_price', 'timestamp']),
  price_aggregates: new Set(['pair_key', 'network', 'window', 'bucket', 'vwap']),
  price_snapshots: new Set(['pair', 'network', 'ts', 'price']),
  indexer_state: new Set(['id', 'network', 'last_cursor', 'last_ledger']),
}

export const CORE_TABLES = new Set(Object.keys(FATAL_COLUMNS))

export interface SchemaVerificationResult {
  valid: boolean
  coreValid: boolean
  missingTables: string[]
  missingColumns: string[]
  coreMissingTables: string[]
  coreMissingColumns: string[]
  nonCoreMissingTables: string[]
  nonCoreMissingColumns: string[]
  checkedAt: string
}

export const EXPECTED_SCHEMA: Record<string, string[]> = Object.fromEntries(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.dbName ?? model.name,
    model.fields
      .filter((f) => f.kind !== 'object')
      .map((f) => f.dbName ?? f.name),
  ]),
)

let cachedVerification: SchemaVerificationResult | null = null

function isFatalColumn(qualifiedColumn: string): boolean {
  const dot = qualifiedColumn.indexOf('.')
  if (dot === -1) return false
  const table = qualifiedColumn.slice(0, dot)
  const col = qualifiedColumn.slice(dot + 1)
  return FATAL_COLUMNS[table]?.has(col) ?? false
}

function buildResult(
  missingTables: string[],
  missingColumns: string[],
): SchemaVerificationResult {
  const coreMissingTables = missingTables.filter((t) => CORE_TABLES.has(t))
  const nonCoreMissingTables = missingTables.filter((t) => !CORE_TABLES.has(t))
  const coreMissingColumns = missingColumns.filter(isFatalColumn)
  const nonCoreMissingColumns = missingColumns.filter((c) => !isFatalColumn(c))

  return {
    valid: missingTables.length === 0 && missingColumns.length === 0,
    coreValid: coreMissingTables.length === 0 && coreMissingColumns.length === 0,
    missingTables,
    missingColumns,
    coreMissingTables,
    coreMissingColumns,
    nonCoreMissingTables,
    nonCoreMissingColumns,
    checkedAt: new Date().toISOString(),
  }
}

function recordSchemaMetrics(result: SchemaVerificationResult): void {
  schema_missing_entities.set({ kind: 'tables' }, result.missingTables.length)
  schema_missing_entities.set({ kind: 'columns' }, result.missingColumns.length)
}

/**
 * Verifies that the connected database contains the expected tables and columns (#352).
 * Runs efficiently via single information_schema queries on startup.
 */
export async function verifyDatabaseSchema(
  pool: Pick<Pool, 'query'> = pgPool,
  expected: Record<string, string[]> = EXPECTED_SCHEMA,
): Promise<SchemaVerificationResult> {
  const missingTables: string[] = []
  const missingColumns: string[] = []

  try {
    // Note: table_schema = 'public' is hard-coded, so a database using another
    // schema would read as everything missing.
    const tableRes = await pool.query(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'`,
    )
    const existingTables = new Set(tableRes.rows.map((r: any) => r.table_name))

    for (const table of Object.keys(expected)) {
      if (!existingTables.has(table)) {
        missingTables.push(table)
      }
    }

    // Only query columns for existing tables to avoid unnecessary joins
    const tablesToQuery = Object.keys(expected).filter((t) => existingTables.has(t))
    if (tablesToQuery.length > 0) {
      const colRes = await pool.query(
        `SELECT table_name, column_name
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = ANY($1)`,
        [tablesToQuery],
      )
      const existingCols = new Set(colRes.rows.map((r: any) => `${r.table_name}.${r.column_name}`))

      for (const table of tablesToQuery) {
        for (const col of expected[table]) {
          if (!existingCols.has(`${table}.${col}`)) {
            missingColumns.push(`${table}.${col}`)
          }
        }
      }
    }
  } catch (err) {
    // Log the real query/connection error rather than masking it as "all tables missing".
    log.error({ err }, 'database schema verification query failed')
    const result = buildResult(Object.keys(expected), [])
    cachedVerification = result
    recordSchemaMetrics(result)
    return result
  }

  const result = buildResult(missingTables, missingColumns)
  cachedVerification = result
  recordSchemaMetrics(result)
  return result
}

export function getCachedSchemaVerification(): SchemaVerificationResult | null {
  return cachedVerification
}

export function resetSchemaVerificationCache(): void {
  cachedVerification = null
}

export class DatabaseSchemaMismatchError extends Error {
  constructor(public readonly result: SchemaVerificationResult) {
    const details = [
      result.missingTables.length > 0 ? `missing tables [${result.missingTables.join(', ')}]` : '',
      result.missingColumns.length > 0 ? `missing columns [${result.missingColumns.join(', ')}]` : '',
    ]
      .filter(Boolean)
      .join('; ')
    super(`Database schema mismatch at startup: ${details}`)
    this.name = 'DatabaseSchemaMismatchError'
  }
}

/**
 * Asserts that the database schema matches expected models (#352).
 * Missing core tables or fatal columns throw DatabaseSchemaMismatchError and stop startup.
 * Any other missing tables or columns are logged clearly and allowed to continue.
 */
export async function assertSchemaValid(
  pool: Pick<Pool, 'query'> = pgPool,
  expected: Record<string, string[]> = EXPECTED_SCHEMA,
): Promise<SchemaVerificationResult> {
  const result = await verifyDatabaseSchema(pool, expected)
  if (!result.coreValid) {
    throw new DatabaseSchemaMismatchError(result)
  }
  if (!result.valid) {
    log.warn(
      {
        missingTables: result.nonCoreMissingTables,
        missingColumns: result.nonCoreMissingColumns,
      },
      'database schema verification found missing non-fatal tables or columns; continuing startup',
    )
  }
  return result
}
