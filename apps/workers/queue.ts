import { first, plus, ref, transaction } from '../shared.ts';

export async function claim(pool, tenant, kinds, now) {
  return transaction(pool, tenant, tx => first(tx, `WITH next AS (
    SELECT id FROM outbox WHERE kind=ANY($1) AND available_at<=$2 AND finished_at IS NULL
      AND (lease_until IS NULL OR lease_until<=$2) ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1
  ) UPDATE outbox j SET lease_id=$3,lease_until=$4 FROM next WHERE j.id=next.id RETURNING j.*`,
    [kinds, now, ref(), plus(now, 30000)]));
}

export async function currentLease(ctx, job) {
  return first(ctx.tx, `SELECT * FROM outbox WHERE id=$1 AND lease_id=$2 AND lease_until>$3
    AND finished_at IS NULL FOR UPDATE`, [job.id, job.lease_id, ctx.clock()]);
}

export async function release(ctx, job, finished, delay = 3000) {
  await ctx.tx.query(`UPDATE outbox SET lease_id=NULL,lease_until=NULL,available_at=$3,finished_at=$4
    WHERE id=$1 AND lease_id=$2 AND finished_at IS NULL`,
    [job.id, job.lease_id, plus(ctx.clock(), delay), finished ? ctx.clock() : null]);
}

export async function tenants(pool) {
  return (await pool.query("SELECT id FROM tenant ORDER BY id")).rows.map(row => row.id);
}
