import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { canonical, fail, first, plus, ref, transaction } from '../shared.ts';
import { makeAuth } from './auth.ts';
import { errorResponse, findRoute, readBody, success, validateInput, validResponse } from './contract.ts';
import { configuration, flows, providers, skills } from './admin.ts';
import { materializeIntent, approve, getIntent, outcome, prepare, reconcile, reject } from './intents.ts';
import { publicViews, runView, startRun } from './runs.ts';
import { caseView, inspectReceipts } from '../orders.ts';
import { decodeField, sealFinancial } from '../finance.ts';

const ownerPaths = /^(?:\/v1\/(?:profiles|connections|ai|response-flows|skills|audit)(?:\/|$)|\/v1\/(?:dashboard\/revisions|evidence\/policy)$)/;
const managers = new Set([
  'post_v1_cases_id_intents','post_v1_intents_id_approve','post_v1_intents_id_reject',
  'post_v1_intents_id_reconcile','post_v1_commands','post_v1_runs_id_benchmark_pairs'
]);

async function dispatch(ctx) {
  switch (ctx.operation) {
    case 'post_v1_runs': return startRun(ctx);
    case 'get_v1_runs_id': return success(await runView(ctx));
    case 'get_v1_cases_id': {
      const result = await caseView(ctx);
      return success(result, 200, result.case_version);
    }
    case 'get_v1_cases_id_receipts': return success(await inspectReceipts(ctx));
    case 'post_v1_cases_id_intents': return prepare(ctx);
    case 'get_v1_intents_id': {
      const intent = await getIntent(ctx.tx, ctx.params.id);
      if (intent.state === 'PREPARED' && intent.expires_at <= ctx.clock()) {
        return success(outcome({ ...intent, state: 'EXPIRED' }), 200, intent.version);
      }
      return success(outcome(intent), 200, intent.version);
    }
    case 'post_v1_intents_id_approve': return approve(ctx);
    case 'post_v1_intents_id_reject': return reject(ctx);
    case 'post_v1_intents_id_reconcile': return reconcile(ctx);
  }
  if (ctx.operation.includes('_ai_')) return providers(ctx);
  if (ctx.operation.includes('_response_flows_')) return flows(ctx);
  if (ctx.operation.includes('_skills')) return skills(ctx);
  return await configuration(ctx) ?? await publicViews(ctx) ?? fail(404, 'OBJECT_NOT_FOUND');
}

function respond(res, result, trace) {
  const { status, body, headers = {} } = result;
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Trace-Id': trace,
    ...(body !== undefined && { 'Content-Type': 'application/json; charset=utf-8' }), ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

export async function makeServer(pool, settings) {
  const auth = await makeAuth(pool, settings);
  const { clock } = settings;
  return createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    const trace = ref();
    try {
      const url = new URL(req.url, settings.origin);
      if (url.origin !== settings.origin) fail(404, 'OBJECT_NOT_FOUND');
      if (req.method === 'GET' && url.pathname === '/readyz') {
        await pool.query('SELECT id FROM tenant LIMIT 1');
        return respond(res, success({ status: 'ready', contract: '1.4.1' }), trace);
      }
      if (req.method === 'POST' && ['/internal/demo-grants/read','/internal/demo-grants/consume'].includes(url.pathname)) {
        const input = await readBody(req, 'application/json', true, 4096);
        if (!input || typeof input !== 'object') fail(404, 'OBJECT_NOT_FOUND');
        return respond(res, await auth.grant(url.pathname, input), trace);
      }
      const { route, params } = findRoute(req.method, url.pathname);
      const write = !['GET','HEAD'].includes(req.method);
      const body = route.bodyType ? await readBody(req, route.bodyType, route.requiredBody) : {};
      if (route.id.includes('_auth_')) {
        validateInput(route, url.searchParams, body);
        return respond(res, validResponse(route, await auth.route(route.id, req, url.searchParams, body)), trace);
      }

      let initialEpoch;
      const execute = () => transaction(pool, null, async tx => {
        const session = await auth.load(tx, req, write);
        initialEpoch ??= session.row.epoch;
        if (initialEpoch !== session.row.epoch) fail(409, 'SESSION_CONTEXT_CHANGED');
        if (route.id === 'get_v1_session') return success(await auth.sessionView(tx, session));
        if (write) {
          auth.requireOrigin(req);
          if (!req.headers['x-session-epoch']) fail(428, 'SESSION_EPOCH_REQUIRED');
          if (req.headers['x-session-epoch'] !== String(session.row.epoch)) fail(409, 'SESSION_CONTEXT_CHANGED');
          if (req.headers['x-csrf-token'] !== session.row.csrf) fail(403, 'CSRF_INVALID');
        }
        const query = validateInput(route, url.searchParams, body);
        if (route.id === 'post_v1_session_switch') {
          const key = req.headers['idempotency-key'];
          if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) fail(428, 'IDEMPOTENCY_KEY_REQUIRED');
          return success(await auth.switch(tx, session, body.target_tenant_ref));
        }
        const membership = session.membership;
        if (!membership) fail(403, 'MEMBERSHIP_REQUIRED');
        const { tenant_ref: tenant, role, member_ref: member, timezone } = membership;
        if ((ownerPaths.test(route.path) && role !== 'owner') ||
            (managers.has(route.id) && role === 'viewer')) fail(403, 'APPROVER_REQUIRED');
        const ctx = { tx, tenant, member, role, timezone, clock, trace, req, params, query, body,
          session: session.row, box: settings.box, integrations: settings.integrations, operation: route.id };
        if (!write) return materializeIntent(ctx, await dispatch(ctx));
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key)) fail(428, 'IDEMPOTENCY_KEY_REQUIRED');
        const keyHash = auth.fingerprint(key);
        const bodyHash = auth.fingerprint(canonical([params, body, req.headers['if-match'] ?? '',
          req.headers['if-none-match'] ?? '']));
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
          [JSON.stringify([tenant, member, route.id, keyHash])]);
        const found = await first(tx, `SELECT * FROM request_dedup WHERE member_id=$1 AND route=$2 AND key_hash=$3`,
          [member, route.id, keyHash]);
        if (found && found.expires_at > clock()) {
          if (found.body_hash !== bodyHash) fail(409, 'IDEMPOTENCY_CONFLICT');
          return materializeIntent(ctx, (await decodeField(tx, 'dedup', found)).response);
        }
        const response = validResponse(route, await dispatch(ctx));
        const responseBox = await sealFinancial(tx, 'dedup', tenant, [member, route.id, keyHash], response);
        await tx.query(`INSERT INTO request_dedup (tenant_id,member_id,route,key_hash,body_hash,response_box,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (tenant_id,member_id,route,key_hash) DO UPDATE SET body_hash=EXCLUDED.body_hash,
          response_box=EXCLUDED.response_box,expires_at=EXCLUDED.expires_at`,
          [tenant, member, route.id, keyHash, bodyHash, responseBox, plus(clock(), 86400000)]);
        return materializeIntent(ctx, response);
      });
      let result = validResponse(route, await execute());
      const stream = route.id === 'get_v1_runs_id' &&
        req.headers.accept?.split(',').some(type => type.trim() === 'application/x-ndjson');
      if (!stream) return respond(res, result, trace);

      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-Trace-Id': trace });
      const until = Date.now() + 15000;
      let sentSeq = -1;
      while (!res.destroyed) {
        if (result.body.last_seq !== sentSeq) {
          sentSeq = result.body.last_seq;
          if (!res.write(JSON.stringify(result.body) + '\n')) break;
        }
        if (!['QUEUED','RUNNING'].includes(result.body.run_state) || Date.now() >= until) break;
        await delay(500);
        if (res.destroyed) return;
        result = validResponse(route, await execute());
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) respond(res, errorResponse(error, trace), trace);
      else res.destroy();
    }
  });
}
