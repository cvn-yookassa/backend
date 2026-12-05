import { first, iso, plus, ref, transaction } from '../shared.ts';
import { allPages } from './executor.ts';
import { tenants } from './queue.ts';
import { receiptTarget } from '../orders.ts';

export async function receiptTick(settings) {
  let processed = 0;
  for (const tenant of await tenants(settings.pool)) {
    const job = await transaction(settings.pool, tenant, tx => first(tx, `WITH next AS (
      SELECT case_id,object_ref FROM receipt_refresh WHERE available_at<=$1 AND (lease_until IS NULL OR lease_until<=$1)
      ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE receipt_refresh r SET lease_id=$2,lease_until=$3 FROM next
    WHERE (r.case_id,r.object_ref)=(next.case_id,next.object_ref) RETURNING r.*`, [
      settings.clock(), ref(), plus(settings.clock(), 30000)
    ]));
    if (!job) continue;
    const target = await transaction(settings.pool, tenant, tx => receiptTarget(tx, job.case_id, job.object_ref));
    const read = settings.integrations.paymentRead;
    let result;
    if (target && read) {
      const scope = { tenant_ref: tenant, connection_ref: target.connection_ref, environment: 'test', trace_id: ref() };
      const filter = target.kind === 'refund' ? { refund_id: target.provider_id } : { payment_id: target.provider_id };
      result = await allPages(cursor => read.receipts(scope, filter, cursor));
    }
    await transaction(settings.pool, tenant, async tx => {
      const lease = await first(tx, `SELECT lease_id,lease_until FROM receipt_refresh WHERE case_id=$1 AND object_ref=$2 FOR UPDATE`,
        [job.case_id, job.object_ref]);
      if (lease?.lease_id !== job.lease_id || lease.lease_until <= settings.clock()) return;
      if (target) {
        const previous = await first(tx, 'SELECT response FROM receipt_snapshot WHERE case_id=$1 AND object_ref=$2',
          [job.case_id, job.object_ref]);
        const unique = result && [...new Map(result.items.filter(item => item.kind === target.kind)
          .map(item => [item.id, item])).values()];
        const items = unique?.map((item, index) => ({ receipt_ref: job.object_ref + ':' + (index + 1),
          object_ref: job.object_ref, kind: target.kind, status: item.status }));
        const response = result && items
          ? { state: items.length ? 'available' : 'empty', checked_at: result.checkedAt, reason_code: null, items }
          : { state: previous && previous.response.items.length ? 'stale' : 'unavailable',
            checked_at: previous?.response.checked_at ?? iso(settings.clock()), reason_code: 'SOURCE_UNAVAILABLE',
            items: previous?.response.items ?? [] };
        await tx.query(`INSERT INTO receipt_snapshot (tenant_id,case_id,object_ref,response,refreshed_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id,case_id,object_ref) DO UPDATE SET
          response=EXCLUDED.response,refreshed_at=EXCLUDED.refreshed_at`,
          [tenant,job.case_id,job.object_ref,response,settings.clock()]);
      }
      await tx.query('DELETE FROM receipt_refresh WHERE case_id=$1 AND object_ref=$2', [job.case_id, job.object_ref]);
    });
    processed++;
  }
  return processed;
}
