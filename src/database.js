import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { loadChecklists } from './references.js';

export const maintenanceLock = 459270126;
export const maintenanceFile = resolve(process.env.PACCO_MAINTENANCE_FILE || '.pacco-maintenance');

export class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function isInMaintenance(path = maintenanceFile) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function connectDatabase(connectionString = process.env.DATABASE_URL, options = {}) {
  if (!connectionString) throw new Error('Set DATABASE_URL to the PostgreSQL database.');
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
  const checkMaintenance = options.checkMaintenance ?? (() => isInMaintenance(options.maintenanceFile));
  pool.on('error', (error) => console.error('PostgreSQL connection failed:', error.message));

  return {
    pool,
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query('SELECT pg_try_advisory_xact_lock_shared($1) AS ready', [maintenanceLock]);
        if (!result.rows[0].ready || await checkMaintenance()) {
          throw new RequestError(503, 'The system is undergoing maintenance. Keep this page open and try again later.');
        }
        const value = await work(client);
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export async function applySchema(client) {
  const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await client.query('SELECT pg_advisory_xact_lock($1)', [maintenanceLock + 1]);
  await client.query(schema);
  const { final } = await loadChecklists();
  await client.query(`
    WITH requirements AS (
      SELECT DISTINCT ON (label_key) label, label_key, position
      FROM (
        SELECT label, translate(lower(btrim(label)), '’', chr(39)) AS label_key, position
        FROM unnest($1::text[]) WITH ORDINALITY AS labels(label, position)
      ) labels
      ORDER BY label_key, position
    ), missing_items AS (
      SELECT t.id AS transaction_id, r.label, r.position
      FROM transactions t CROSS JOIN requirements r
      WHERE t.type = 'final' AND NOT EXISTS (
        SELECT 1 FROM audit_events e WHERE e.transaction_id = t.id AND e.kind = 'void'
      ) AND NOT EXISTS (
        SELECT 1 FROM checklist_items i WHERE i.transaction_id = t.id
          AND translate(lower(btrim(i.label)), '’', chr(39)) = r.label_key
      )
    ), revised_transactions AS (
      UPDATE transactions SET revision = revision + 1
      WHERE id IN (SELECT transaction_id FROM missing_items)
      RETURNING id, project_id
    ), added_items AS (
      INSERT INTO checklist_items (transaction_id, label, state)
      SELECT i.transaction_id, i.label, 'N/A'
      FROM missing_items i JOIN revised_transactions t ON t.id = i.transaction_id
      ORDER BY i.transaction_id, i.position
      RETURNING *
    )
    INSERT INTO audit_events (project_id, transaction_id, kind, actor_name, actual_on, details)
    SELECT t.project_id, t.id, 'checklist', 'Database migration',
      (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila')::date,
      jsonb_build_object('changes', jsonb_agg(jsonb_build_object(
        'before', NULL, 'after', to_jsonb(i) - 'transaction_id'
      ) ORDER BY i.id))
    FROM added_items i JOIN revised_transactions t ON t.id = i.transaction_id
    GROUP BY t.project_id, t.id
  `, [final]);
}

export async function migrate(database) {
  await database.transaction(applySchema);
}
