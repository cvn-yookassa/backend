import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const origin = new URL(process.env.STAND_ORIGIN ?? 'https://localhost:18443').origin;
const runtime = resolve(process.env.RUNTIME_DIR ?? '.runtime/stand');
const ca = await readFile(resolve(runtime, 'tls/ca.crt'));
assert.ok(['https://localhost:', 'https://127.0.0.1:'].some(prefix => origin.startsWith(prefix)));

function browser() {
  const cookies = new Map();
  return (path, { method = 'GET', form, body, headers = {} } = {}) => new Promise((resolveResponse, reject) => {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    const data = form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined;
    const req = request(url, { method, ca, headers: {
      ...headers, Cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; '),
      ...(data && { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'Content-Length': Buffer.byteLength(data) })
    }, timeout: 8000 }, res => {
      for (const header of res.headers['set-cookie'] ?? []) {
        const [key, value] = header.split(';')[0].split('=');
        if (value) cookies.set(key, value);
        else cookies.delete(key);
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolveResponse({ status: res.statusCode, headers: res.headers, text,
            json: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : null });
        } catch { reject(new Error('INVALID_SMOKE_RESPONSE')); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('SMOKE_TIMEOUT')));
    req.on('error', reject);
    req.end(data);
  });
}

async function demoLogin(client, persona) {
  const accounts = await client('/auth/demo-accounts');
  assert.equal(accounts.status, 200);
  assert.ok(accounts.json.some(item => item.persona_key === persona));
  const started = await client('/auth/demo/start', { method: 'POST', headers: { Origin: origin },
    form: { csrf_token: accounts.headers['x-csrf-token'], persona_key: persona } });
  assert.equal(started.status, 303);
  const authorization = await client(started.headers.location);
  assert.ok([302,303].includes(authorization.status), 'Keycloak demo authorizes: ' + authorization.status);
  const callback = await client(authorization.headers.location);
  assert.equal(callback.status, 303, callback.json?.code);
  const session = await client('/v1/session');
  assert.equal(session.status, 200, session.json?.code);
  assert.equal(session.json.environment, 'demo');
  assert.ok(session.headers['cache-control'].includes('no-store'));
  return { authorization: started.headers.location, session: session.json, trace_id: session.headers['x-trace-id'] };
}

function mutationHeaders(session, version) {
  return { Origin: origin, 'X-Session-Epoch': String(session.session_epoch), 'X-CSRF-Token': session.csrf_token,
    'Idempotency-Key': randomUUID(), ...(version && { 'If-Match': '"' + version + '"' }) };
}

const manager = browser();
const owner = browser();
const alpha = await demoLogin(manager, 'dual-manager');
assert.equal(alpha.session.active_tenant, 'alpha');
assert.equal((await manager(alpha.authorization)).status, 401);
assert.equal((await manager('/internal/demo-grants/read', { method: 'POST', body: { handle: 'smoke' } })).status, 404);
const switched = await manager('/v1/session/switch', { method: 'POST',
  headers: mutationHeaders(alpha.session), body: { target_tenant_ref: 'beta' } });
assert.equal(switched.status, 200, switched.json?.code);
assert.equal(switched.json.active_tenant, 'beta');
assert.equal(switched.json.session_epoch, alpha.session.session_epoch + 1);

const ownerLogin = await demoLogin(owner, 'beta-owner');
assert.equal(ownerLogin.session.role, 'owner');
const b31 = await manager('/v1/cases/case_b31');
assert.equal(b31.status, 200, b31.json?.code);
assert.equal(b31.json.order_ref, 'B31');
assert.equal(b31.json.refund_requests[0].requested_minor, 90000);

const prepared = await manager('/v1/cases/case_b31/intents', { method: 'POST',
  headers: mutationHeaders(switched.json), body: { type: 'REFUND', expected_case_version: b31.json.case_version,
    refund_request_ref: b31.json.refund_requests[0].refund_request_ref, payment_ref: b31.json.refund_requests[0].payment_ref,
    mode: 'partial', requested_minor: 90000 } });
assert.ok([200,201].includes(prepared.status), prepared.json?.code);
assert.equal(prepared.json.eligible_role, 'owner');
const intentUrl = '/v1/intents/' + encodeURIComponent(prepared.json.intent_id);
const handoff = await owner(intentUrl);
assert.equal(handoff.status, 200, handoff.json?.code);
let approvedTrace;
if (handoff.json.intent_state === 'PREPARED') {
  const confirmation = await owner(intentUrl + '/approve', { method: 'POST',
    headers: mutationHeaders(ownerLogin.session, handoff.json.version),
    body: { action_token: handoff.json.ui.primary_action.action_token } });
  assert.equal(confirmation.status, 202, confirmation.json?.code);
  approvedTrace = confirmation.headers['x-trace-id'];
} else assert.equal(handoff.json.intent_state, 'APPROVED');

const ordinary = browser();
const login = await ordinary('/auth/login');
assert.equal(login.status, 302);
const page = await ordinary(login.headers.location);
assert.equal(page.status, 200);
const form = /<form[^>]*\bid="kc-form-login"[^>]*>/i.exec(page.text)?.[0];
const action = /\baction="([^"]+)"/i.exec(form)?.[1]?.replaceAll('&amp;', '&');
assert.ok(action);
const signedIn = await ordinary(action, { method: 'POST', form: {
  username: 'demo-employee', password: (await readFile(resolve(runtime, 'secrets/ordinary_password'), 'utf8')).trim(),
  credentialId: ''
} });
assert.ok([302,303].includes(signedIn.status));
assert.equal((await ordinary(signedIn.headers.location)).status, 303);
const ordinarySession = await ordinary('/v1/session');
assert.equal(ordinarySession.status, 200);
assert.equal(ordinarySession.json.role, 'manager');
const loggedOut = await ordinary('/auth/logout', { method: 'POST', headers: { Origin: origin },
  form: { csrf_token: ordinarySession.json.csrf_token } });
assert.equal(loggedOut.status, 303);
assert.equal((await ordinary('/v1/session')).status, 401);

const status = { profile: 'local-compose', demo_keycloak: 'passed', ordinary_keycloak: 'passed',
  tenant_switch: 'passed', approval_to_archive: 'enqueued',
  trace_ids: [alpha.trace_id, ownerLogin.trace_id, ordinarySession.headers['x-trace-id'], approvedTrace].filter(Boolean) };
if (process.env.ORDERRESCUE_STAND_REPORT) {
  await writeFile(process.env.ORDERRESCUE_STAND_REPORT, JSON.stringify(status, null, 2) + '\n');
}
console.log(JSON.stringify(status));
