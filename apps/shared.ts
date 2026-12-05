import { readFile, readdir } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { assignFinanceKeys, backfillFinancial, decodeField, openAmount, sealFinancial } from './finance.ts';

export const ref = () => randomUUID();
export const token = () => randomBytes(32).toString('base64url');
export const digest = (data) => createHash('sha256').update(data).digest('hex');
export const mac = (key, data) => createHmac('sha256', key).update(data).digest('base64url');
export const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const canonical = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
};

export function iso(value: Date | string) { return new Date(value).toISOString(); }
export const realClock = () => new Date();
export const plus = (date: Date, ms: number) => new Date(+date + ms);
export const first = async (tx, sql, args = []) => (await tx.query(sql, args)).rows[0];

export async function secret(name) {
  const path = process.env[name + '_FILE'];
  return path ? (await readFile(path, 'utf8')).trim() : process.env[name];
}

export async function openPool() {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    password: await secret('PGPASSWORD'),
    options: '-c search_path=orderrescue_app,pg_catalog',
    max: Number(process.env.PGPOOL_MAX ?? 10),
    statement_timeout: 8000,
    connectionTimeoutMillis: 5000
  });
  pool.on('error', () => console.error(JSON.stringify({ code: 'DATABASE_POOL_ERROR' })));
  return pool;
}

export async function transaction(pool, tenant, work) {
  const client = await pool.connect();
  const clearFinance = assignFinanceKeys(pool, client);
  let failedRollback: Error | undefined;
  try {
    await client.query('BEGIN');
    if (tenant) await setTenant(client, tenant);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollback) { failedRollback = rollback as Error; }
    throw error;
  } finally {
    clearFinance();
    client.release(failedRollback);
  }
}

export function setTenant(tx, tenant) {
  return tx.query("SELECT set_config('app.tenant_id',$1,true),set_config('orderrescue.tenant_ref',$1,true)", [tenant]);
}

export async function migrate(pool, through = Infinity) {
  const location = new URL('../db/migrations/', import.meta.url);
  await transaction(pool, null, async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('orderrescue_app.migrations'))");
    await tx.query('CREATE TABLE IF NOT EXISTS migration (name text PRIMARY KEY, digest text NOT NULL)');
    for (const name of (await readdir(location)).filter(name => /^\d+_.+\.sql$/.test(name)).sort()) {
      if (Number.parseInt(name, 10) > through) break;
      const sql = await readFile(new URL(name, location), 'utf8');
      const hash = digest(sql);
      const old = await first(tx, 'SELECT digest FROM migration WHERE name=$1', [name]);
      if (old?.digest === hash) continue;
      if (old) throw new Error('MIGRATION_CHECKSUM_MISMATCH');
      if (name === '005_finance_required.sql') await backfillFinancial(tx, setTenant);
      await tx.query(sql);
      await tx.query('INSERT INTO migration VALUES ($1,$2)', [name, hash]);
    }
  });
}

export class Fault extends Error {
  status: number;
  field: string | null;
  refresh: string | null;
  constructor(status, code, field = null, refresh = null) {
    super(code); this.status = status; this.field = field; this.refresh = refresh;
  }
}
export function fail(status, code, field = null, refresh = null): never {
  throw new Fault(status, code, field, refresh);
}
export function object(row) {
  if (!row) fail(404, 'OBJECT_NOT_FOUND');
  return row;
}
export function match(request, version) {
  if (!version && request.headers['if-none-match'] === '*') return;
  if (!request.headers['if-match']) fail(428, 'VERSION_REQUIRED');
  if (version < 1 || request.headers['if-match'] !== '"' + version + '"') fail(412, 'VERSION_CHANGED');
}

export async function getConfig(tx, key, readDefault = null) {
  const row = await first(tx, 'SELECT * FROM config WHERE key=$1', [key]);
  return (key === 'profile' ? await decodeField(tx, 'profile', row) : row) ?? { version: 0, value: readDefault };
}

export async function putConfig(ctx, key, value, version) {
  const box = key === 'profile' ? await sealFinancial(ctx.tx, 'profile', ctx.tenant, [key], value) : null;
  const visible = box ? 'null' : JSON.stringify(value);
  const updated = version === 0
    ? await ctx.tx.query('INSERT INTO config (tenant_id,key,version,value,value_box) VALUES ($1,$2,1,$3,$4) ON CONFLICT DO NOTHING',
      [ctx.tenant, key, visible, box])
    : await ctx.tx.query('UPDATE config SET version=version+1,value=$1,value_box=$2 WHERE key=$3 AND version=$4',
      [visible, box, key, version]);
  if (updated.rowCount !== 1) fail(412, 'VERSION_CHANGED');
  return version + 1;
}

export async function audit(ctx, code, identifiers = {}) {
  const { seq } = await first(ctx.tx, `INSERT INTO audit_counter (tenant_id,seq) VALUES ($1,1)
    ON CONFLICT (tenant_id) DO UPDATE SET seq=audit_counter.seq+1 RETURNING seq`, [ctx.tenant]);
  const eventRef = ref();
  const { caseId = null, intentId = null, refundRequestId = null } = identifiers;
  await ctx.tx.query(`INSERT INTO audit_event (tenant_id,seq,source_event_ref,event_code,occurred_at,member_id,
    actor_role,case_id,intent_id,refund_request_id,trace_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ctx.tenant, seq, eventRef, code, ctx.clock(), ctx.member ?? null, ctx.role ?? null, caseId, intentId, refundRequestId, ctx.trace]);
  return { seq, eventRef };
}

export async function enqueue(ctx, kind, id, version, candidateBox = null) {
  await ctx.tx.query(`INSERT INTO outbox (tenant_id,id,kind,intent_id,run_id,version,trace_id,available_at,candidate_box)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
    ctx.tenant, ref(), kind, kind === 'SCAN' ? null : id, kind === 'SCAN' ? id : null,
    version, ctx.trace, ctx.clock(), candidateBox
  ]);
}

export async function lockScope(tx, table, id) {
  if (table === 'payment') return openAmount(tx, 'payment',
    object(await first(tx, 'SELECT * FROM payment_attempt WHERE id=$1 FOR UPDATE', [id])));
  return openAmount(tx, 'order', object(await first(tx, 'SELECT * FROM order_snapshot WHERE id=$1 FOR UPDATE', [id])));
}
