import { audit, enqueue, fail, first, getConfig, iso, object, plus, putConfig, ref } from '../shared.ts';
import { success } from './contract.ts';
import { defaultGraph } from '../graph.ts';
import { decodeField, sealFinancial } from '../finance.ts';

export const emptyComparison = { source: 'unavailable', pair_count: 0, protocol: 'diagnosis_v1',
  manual: null, assisted: null, delta_seconds: null, reduction_pct: null };
export const emptyTotals = { eligible_orders: 0, checked_orders: 0, exception_orders: 0 };
const evidenceCodes = ['intent.prepared','intent.approved','intent.rejected','intent.sending',
  'intent.succeeded','intent.submitted','intent.unknown','intent.failed','intent.expired','intent.stale'];

const localDate = (time, zone) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric',
  month: '2-digit', day: '2-digit' }).format(time);
function midnight(dateString, zone) {
  const utc = +new Date(dateString + 'T00:00:00.000Z');
  const actual = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(utc)).find(part => part.type === 'timeZoneName').value;
  const offset = /GMT([+-])(\d\d):(\d\d)/.exec(actual);
  const minutes = offset ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1) : 0;
  let lower = utc - minutes * 60000 - 6 * 3600000;
  let upper = utc - minutes * 60000 + 6 * 3600000;
  while (upper - lower > 1) {
    const mid = Math.floor((upper + lower) / 2);
    if (localDate(new Date(mid), zone) >= dateString) upper = mid;
    else lower = mid;
  }
  return new Date(upper);
}

export function periodBounds(choice, now, zone) {
  if (typeof choice === 'object') {
    if (+new Date(choice.from) >= +new Date(choice.to)) fail(422, 'INVALID_FIELD', 'period');
    return { from: iso(choice.from), to: iso(choice.to) };
  }
  const today = localDate(now, zone);
  const day = new Date(today + 'T00:00:00Z');
  const prev = iso(plus(day, -86400000)).slice(0, 10);
  const next = iso(plus(day, 86400000)).slice(0, 10);
  return choice === 'yesterday'
    ? { from: iso(midnight(prev, zone)), to: iso(midnight(today, zone)) }
    : { from: iso(midnight(today, zone)), to: iso(midnight(next, zone)) };
}

async function commands(ctx, id = null) {
  const rows = (await ctx.tx.query(`SELECT key,value FROM config WHERE key LIKE 'command:%'
    AND ($1::text IS NULL OR key='command:' || $1) ORDER BY key`, [id])).rows;
  return rows.map(({ value }) => value).filter(row => row.member_id === ctx.member || row.command.scope === 'shared')
    .map(row => row.command);
}

export async function startRun(ctx) {
  const input = ctx.body;
  const command = input.command_id ? object((await commands(ctx, input.command_id))[0]) : null;
  const profile = await getConfig(ctx.tx, 'profile');
  const flow = await getConfig(ctx.tx, 'flow');
  const skill = await getConfig(ctx.tx, 'skill');
  const provider = await getConfig(ctx.tx, 'active-provider');
  const policy = await getConfig(ctx.tx, 'evidence-policy', { depth: 10 });
  const selected = provider.value && (await getConfig(ctx.tx,
    'provider:' + provider.value.provider_id + ':' + provider.value.revision)).value;
  const at = ctx.clock();
  const id = ref();
  const { seq } = await audit(ctx, 'run.started');
  const settings = { request_text: input.request_text?.trim() || null, period: periodBounds(input.period ?? command.period_rule, at, profile.value?.settings.timezone ?? ctx.timezone),
    filters: input.filters ?? command?.filters ?? {}, profile, flow: flow.value?.published?.definition ?? defaultGraph,
    flow_revision: flow.value?.published?.revision ?? 0, skill_revision: skill.value?.active_revision ?? null,
    provider: selected ?? null, before_seq: seq };
  const response = { run_id: id, run_state: 'QUEUED', snapshot_ref: ref(), before_seq: seq,
    evidence_limit: policy.value.depth, evidence_policy_version: policy.version + 1, source_coverage: [],
    totals: emptyTotals, comparison: emptyComparison, cases: [],
    events: [{ seq: 1, stage_code: 'QUEUED', occurred_at: iso(at) }], last_seq: 1, next_cursor: null,
    ui: { ui_version: 'ui.v1', component: 'case_list' } };
  await ctx.tx.query(`INSERT INTO scan_run (tenant_id,id,member_id,started_at,settings_box,response) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenant, id, ctx.member, at, await sealFinancial(ctx.tx, 'runSettings', ctx.tenant, [id], settings), response]);
  await enqueue(ctx, 'SCAN', id, 1);
  return success({ run_id: id, state: 'QUEUED', poll_after_ms: 500 }, 202);
}

export async function loadRun(ctx, id = ctx.params.id) {
  return object(await first(ctx.tx, 'SELECT * FROM scan_run WHERE id=$1', [id]));
}

const pageSize = 50;
function cursor(scope, offset) {
  return Buffer.from(JSON.stringify([scope, offset])).toString('base64url');
}
function readCursor(scope, value) {
  if (!value) return 0;
  try {
    const [bound, offset] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (bound === scope && Number.isSafeInteger(offset) && offset > 0) return offset;
  } catch { /* Invalid cursor. */ }
  fail(422, 'INVALID_FIELD', 'cursor');
}

export async function runView(ctx) {
  const { response } = await loadRun(ctx);
  const { reason, after_seq = 0 } = ctx.query;
  const rows = reason ? response.cases.filter(row => row.reason_codes.includes(reason)) : response.cases;
  const scope = response.run_id + ':' + (reason ?? '');
  const offset = readCursor(scope, ctx.query.cursor);
  const next = offset + pageSize;
  return { ...response, cases: rows.slice(offset, next),
    events: response.events.filter(event => event.seq > after_seq),
    next_cursor: next < rows.length ? cursor(scope, next) : null };
}

export async function publicViews(ctx) {
  switch (ctx.operation) {
    case 'get_v1_commands': return success(await commands(ctx));
    case 'post_v1_commands': {
      if (ctx.body.scope === 'shared' && ctx.role !== 'owner') fail(403, 'APPROVER_REQUIRED');
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(ctx.body.label_code)) fail(422, 'INVALID_FIELD', 'label_code');
      const command = { command_id: ref(), ...ctx.body };
      await putConfig(ctx, 'command:' + command.command_id, { member_id: ctx.member, command }, 0);
      await audit(ctx, 'command.created');
      return success(command, 201);
    }
    case 'get_v1_dashboard': {
      const run = await loadRun(ctx, ctx.query.run_id);
      const config = await getConfig(ctx.tx, 'dashboard', { schema_version: 1, widgets: [] });
      const { totals, comparison, source_coverage } = run.response;
      return success({ dashboard_id: config.version ? 'dashboard_' + ctx.tenant : null, run_id: run.id,
        revision: config.version, snapshot_at: iso(run.started_at), totals, comparison, source_coverage,
        spec: config.value, ui: { ui_version: 'ui.v1', component: 'dashboard' } }, 200, config.version || null);
    }
    case 'post_v1_runs_id_benchmark_pairs': {
      const run = object(await first(ctx.tx, 'SELECT * FROM scan_run WHERE id=$1 FOR UPDATE', [ctx.params.id]));
      if (run.response.snapshot_ref !== ctx.body.snapshot_ref || !['COMPLETE','PARTIAL'].includes(run.response.run_state)) {
        fail(409, 'SNAPSHOT_MISMATCH');
      }
      const { manual, assisted, protocol } = ctx.body;
      if (manual.active_seconds <= 0 || assisted.active_seconds <= 0 ||
          protocol !== 'diagnosis_v1') fail(422, 'INVALID_FIELD');
      const pair = { pair_id: ref(), source: 'operator_entered' };
      await putConfig(ctx, 'benchmark:' + pair.pair_id, { ...ctx.body, run_id: run.id }, 0);
      const pairs = (await ctx.tx.query(`SELECT value FROM config WHERE key LIKE 'benchmark:%'
        AND value->>'run_id'=$1`, [run.id])).rows.map(row => row.value);
      function average(field) {
        const times = pairs.reduce((sum, item) => sum + item[field].active_seconds, 0);
        const steps = pairs.every(item => Number.isInteger(item[field].human_steps))
          ? Math.round(pairs.reduce((sum, item) => sum + item[field].human_steps, 0) / pairs.length) : null;
        return { active_seconds: Math.round(times / pairs.length), human_steps: steps };
      }
      const m = average('manual');
      const a = average('assisted');
      const delta = m.active_seconds - a.active_seconds;
      const comparison = { source: pair.source, pair_count: pairs.length, protocol, manual: m, assisted: a,
        delta_seconds: delta, reduction_pct: Math.round(delta * 100 / m.active_seconds) };
      await ctx.tx.query('UPDATE scan_run SET response=$2 WHERE id=$1', [run.id, { ...run.response, comparison }]);
      return success(pair, 201);
    }
    case 'get_v1_runs': {
      const { rows } = await ctx.tx.query(`SELECT tenant_id,id,started_at,settings_box FROM scan_run
        WHERE tenant_id=$1 AND member_id=$2 ORDER BY started_at DESC,id DESC LIMIT 30`, [ctx.tenant, ctx.member]);
      const formatter = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit', timeZone: ctx.timezone });
      const history = [];
      for (const row of rows) {
        const { settings } = await decodeField(ctx.tx, 'runSettings', row);
        history.push({ id: row.id, name: settings.request_text || 'Разбор заказов', time: formatter.format(row.started_at) });
      }
      return success(history);
    }
    case 'get_v1_evidence_policy': {
      const config = await getConfig(ctx.tx, 'evidence-policy', { depth: 10 });
      return success({ depth: config.value.depth, version: config.version + 1 }, 200, config.version + 1);
    }
    case 'get_v1_evidence_audit': {
      const q = ctx.query;
      const run = await loadRun(ctx, q.run_id);
      const stored = await first(ctx.tx, 'SELECT 1 FROM run_case WHERE run_id=$1 AND case_id=$2', [run.id, q.case_id]);
      if (!stored) fail(404, 'OBJECT_NOT_FOUND');
      if (q.before_seq !== run.response.before_seq) fail(409, 'SNAPSHOT_MISMATCH');
      const policy = await getConfig(ctx.tx, 'evidence-policy', { depth: 10 });
      const limit = Math.min(q.limit, run.response.evidence_limit, policy.value.depth);
      const allowed = ctx.role === 'viewer' ? ['intent.succeeded','intent.failed','intent.submitted'] : evidenceCodes;
      const { rows } = await ctx.tx.query(`SELECT seq,source_event_ref,event_code AS kind,occurred_at,actor_role,
        intent_id,refund_request_id FROM audit_event WHERE case_id=$1 AND seq<$2 AND event_code=ANY($3)
        ORDER BY seq DESC LIMIT $4`, [q.case_id, q.before_seq, allowed, limit + 1]);
      return success({ case_ref: q.case_id, run_ref: run.id, source: 'audit', before_seq: q.before_seq, limit,
        has_older_authorized_events: rows.length > limit, items: rows.slice(0, limit).map(row => ({
          seq: row.seq, source_event_ref: row.source_event_ref, kind: row.kind, observed_at: iso(row.occurred_at),
          ...(ctx.role !== 'viewer' && row.actor_role && { actor_role: row.actor_role }),
          ...(row.intent_id && { operation_ref: row.intent_id }),
          ...(row.refund_request_id && { refund_request_ref: row.refund_request_id })
        })) });
    }
    case 'get_v1_audit': {
      const q = ctx.query;
      if (+new Date(q.from) >= +new Date(q.to)) fail(422, 'INVALID_FIELD', 'from');
      const limit = q.limit ?? 50;
      const scope = JSON.stringify([ctx.tenant, q.from, q.to, q.case_id, q.intent_id]);
      const offset = readCursor(scope, q.cursor);
      const { rows } = await ctx.tx.query(`SELECT seq,event_code,occurred_at,actor_role,case_id,intent_id,trace_id FROM audit_event
        WHERE occurred_at>=$1 AND occurred_at<$2 AND ($3::text IS NULL OR case_id=$3) AND
        ($4::text IS NULL OR intent_id=$4) AND ($5=0 OR seq<$5) ORDER BY seq DESC LIMIT $6`,
        [q.from, q.to, q.case_id ?? null, q.intent_id ?? null, offset, limit + 1]);
      const events = rows.slice(0, limit).map(row =>
        Object.fromEntries(Object.entries({ ...row, occurred_at: iso(row.occurred_at) }).filter(([, value]) => value !== null)));
      return success({ events, next_cursor: rows.length > limit ? cursor(scope, events.at(-1).seq) : null });
    }
  }
}
