import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { digest, equal, fail, first, mac, plus, secret, setTenant, token, transaction } from '../shared.ts';

const sessionCookie = '__Host-or-session';
const browserCookie = '__Host-demo-bind';
const csrfCookie = '__Host-or-login';
const cookie = (req, name) => (req.headers.cookie ?? '').split(/;\s*/)
  .find(item => item.startsWith(name + '='))?.slice(name.length + 1);
const bake = (name, value, age) => name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age;
const personas = ['alpha-manager', 'alpha-owner', 'alpha-viewer', 'beta-manager', 'beta-owner', 'beta-viewer', 'dual-manager'];
const personaList = personas.map(persona_key => ({
  persona_key,
  label: { alpha: 'Alpha Fashion', beta: 'Beta Gadgets', dual: 'Alpha Fashion и Beta Gadgets' }[persona_key.split('-')[0]],
  role: persona_key.split('-')[1]
}));

export async function makeAuth(pool, settings) {
  const { clock } = settings;
  const origin = settings.origin;
  const primary = settings.primary ?? {
    issuer: process.env.OIDC_PRIMARY_ISSUER, client: process.env.OIDC_CLIENT_ID,
    secret: await secret('OIDC_CLIENT_SECRET')
  };
  const demo = settings.demo ?? {
    issuer: process.env.OIDC_DEMO_ISSUER, client: process.env.OIDC_DEMO_CLIENT_ID,
    secret: await secret('OIDC_DEMO_CLIENT_SECRET')
  };
  const pem = await secret('DEMO_PRIVATE_KEY');
  const signer = settings.signer ?? (pem && createPrivateKey(pem));
  const integrityKey = settings.integrityKey ?? await secret('APP_INTEGRITY_KEY') ?? primary.secret;
  if (!integrityKey || !primary.issuer || !primary.client || !primary.secret) throw new Error('OIDC_CONFIG_REQUIRED');
  if (new URL(origin).protocol !== 'https:') throw new Error('HTTPS_ORIGIN_REQUIRED');
  const fingerprint = value => mac(integrityKey, value);
  const callback = origin + '/auth/callback';

  function requireOrigin(req) {
    if (req.headers.origin !== origin) fail(403, 'CSRF_INVALID');
  }

  async function rate(tx) {
    const now = clock();
    await tx.query('DELETE FROM login_rate WHERE expires_at<=$1', [now]);
    const bucket = String(Math.floor(+now / 60000));
    const { attempts } = await first(tx, `INSERT INTO login_rate VALUES ($1,1,$2)
      ON CONFLICT (bucket) DO UPDATE SET attempts=login_rate.attempts+1 RETURNING attempts`, [bucket, plus(now, 120000)]);
    if (attempts > 120) fail(429, 'RATE_LIMITED');
    await tx.query('DELETE FROM oidc_transaction WHERE expires_at<=$1', [now]);
    await tx.query('DELETE FROM demo_grant WHERE expires_at<=$1', [now]);
    await tx.query('DELETE FROM session WHERE expires_at<=$1', [now]);
  }

  async function begin(demoPersona) {
    const config = demoPersona ? demo : primary;
    const browser = token();
    const state = token();
    const nonce = token();
    const verifier = token();
    const challenge = Buffer.from(digest(verifier), 'hex').toString('base64url');
    const location = new URL(config.issuer + '/protocol/openid-connect/auth');
    location.search = new URLSearchParams({ client_id: config.client, response_type: 'code', scope: 'openid',
      redirect_uri: callback, state, nonce, code_challenge: challenge, code_challenge_method: 'S256' }).toString();

    await transaction(pool, null, async tx => {
      await rate(tx);
      const now = clock();
      await tx.query('INSERT INTO oidc_transaction VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [digest(state), fingerprint(browser), verifier, nonce, config.issuer, Boolean(demoPersona), plus(now, 180000)]);
      if (!demoPersona) return;
      const handle = token();
      const jti = token();
      const context = digest(JSON.stringify([config.issuer, config.client, callback, state, nonce, challenge, 'S256']));
      const exp = Math.floor(+now / 1000) + 60;
      const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const ticket = enc({ alg: 'EdDSA', typ: 'JWT' }) + '.' + enc({
        jti, iss: process.env.DEMO_TICKET_ISSUER ?? 'orderrescue-demo-bff', aud: config.client,
        exp, persona_key: demoPersona, context_digest: context
      });
      const signed = ticket + '.' + sign(null, Buffer.from(ticket), signer).toString('base64url');
      await tx.query('INSERT INTO demo_grant VALUES ($1,$2,$3,$4,$5,$6,null)',
        [digest(handle), fingerprint(browser), context, jti, signed, new Date(exp * 1000)]);
      location.searchParams.set('demo_grant', handle);
    });
    return { status: demoPersona ? 303 : 302, headers: { Location: location.href,
      'Set-Cookie': bake(browserCookie, browser, 180) } };
  }

  async function exchange(config, login, code) {
    const remote = new URL(config.issuer);
    const internal = process.env.OIDC_INTERNAL_BASE
      ? new URL(process.env.OIDC_INTERNAL_BASE.replace(/\/$/, '') + '/realms/' +
          encodeURIComponent(remote.pathname.split('/').at(-1)))
      : remote;
    const endpoint = name => internal.href + '/protocol/openid-connect/' + name;
    const fetcher = settings.oidcFetch ?? fetch;
    const headers = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': new URL(origin).host };
    const response = await fetcher(endpoint('token'), { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callback,
        code_verifier: login.verifier, client_id: config.client, client_secret: config.secret }) });
    if (!response.ok) fail(401, 'SESSION_REQUIRED');
    const parts = (await response.json()).id_token?.split('.');
    if (parts?.length !== 3) fail(401, 'SESSION_REQUIRED');
    const parse = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const header = parse(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') fail(401, 'SESSION_REQUIRED');
    const keyResponse = await fetcher(endpoint('certs'), { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
    if (!keyResponse.ok) fail(401, 'SESSION_REQUIRED');
    const key = (await keyResponse.json()).keys?.find(key => key.kid === header.kid && key.kty === 'RSA');
    if (!key || !verify('sha256', Buffer.from(parts[0] + '.' + parts[1]),
      createPublicKey({ format: 'jwk', key }), Buffer.from(parts[2], 'base64url'))) fail(401, 'SESSION_REQUIRED');
    const claims = parse(parts[1]);
    const now = +clock() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(config.client) || ((claims.azp || audiences.length > 1) && claims.azp !== config.client) ||
        claims.iss !== config.issuer || claims.nonce !== login.nonce || !Number.isFinite(claims.exp) || claims.exp <= now ||
        !Number.isFinite(claims.iat) || claims.iat > now + 60 || (claims.nbf !== undefined && claims.nbf > now) ||
        typeof claims.sub !== 'string' || !claims.sub) fail(401, 'SESSION_REQUIRED');
    return claims.sub;
  }

  const memberships = async (tx, issuer, subject) => (await tx.query(
    'SELECT * FROM memberships_for($1,$2)', [issuer, subject])).rows;

  async function finish(req, query) {
    const state = query.get('state');
    const binding = cookie(req, browserCookie);
    if (!state || !binding || !query.get('code')) fail(401, 'SESSION_REQUIRED');
    const login = await transaction(pool, null, async tx => {
      const row = await first(tx, 'SELECT * FROM oidc_transaction WHERE state_hash=$1 FOR UPDATE', [digest(state)]);
      if (!row || row.expires_at <= clock() || !equal(row.browser_hash, fingerprint(binding)) ||
          row.issuer !== query.get('iss')) fail(401, 'SESSION_REQUIRED');
      await tx.query('DELETE FROM oidc_transaction WHERE state_hash=$1', [digest(state)]);
      return row;
    });
    const config = login.demo ? demo : primary;
    let subject;
    try { subject = await exchange(config, login, query.get('code')); }
    catch { fail(401, 'SESSION_REQUIRED'); }
    const sessionId = token();
    await transaction(pool, null, async tx => {
      const shops = await memberships(tx, config.issuer, subject);
      if (!shops.length) fail(403, 'MEMBERSHIP_REQUIRED');
      const former = cookie(req, sessionCookie);
      if (former) await tx.query('DELETE FROM session WHERE id_hash=$1', [digest(former)]);
      await tx.query(`INSERT INTO session (id_hash,issuer,subject,tenant_id,csrf,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        digest(sessionId), config.issuer, subject, shops[0].tenant_ref, token(), plus(clock(), 8 * 3600000)
      ]);
    });
    return { status: 303, headers: { Location: '/', 'Set-Cookie': [
      bake(sessionCookie, sessionId, 8 * 3600), bake(browserCookie, '', 0), bake(csrfCookie, '', 0)
    ] } };
  }

  async function load(tx, req, write = false) {
    const id = cookie(req, sessionCookie);
    if (!id) fail(401, 'SESSION_REQUIRED');
    const row = await first(tx, 'SELECT * FROM session WHERE id_hash=$1' + (write ? ' FOR UPDATE' : ''), [digest(id)]);
    if (!row || row.expires_at <= clock()) fail(401, 'SESSION_REQUIRED');
    const shops = await memberships(tx, row.issuer, row.subject);
    const membership = shops.find(shop => shop.tenant_ref === row.tenant_id);
    await setTenant(tx, membership?.tenant_ref ?? '');
    return { row, shops, membership };
  }

  async function sessionView(tx, auth) {
    const member = auth.membership;
    const row = auth.row;
    const run = member && await first(tx,
      'SELECT id FROM scan_run WHERE member_id=$1 ORDER BY started_at DESC,id DESC LIMIT 1', [member.member_ref]);
    return { active_tenant: member?.tenant_ref ?? null, role: member?.role ?? null,
      memberships: auth.shops.map(({ tenant_ref, label, role }) => ({ tenant_ref, label, role })),
      session_epoch: row.epoch, environment: member?.environment ?? 'test',
      csrf_token: row.csrf, ...(run && { last_run_id: run.id }), ...(member && { timezone: member.timezone }) };
  }

  return {
    load, sessionView, requireOrigin, fingerprint,
    async switch(tx, auth, target) {
      const selected = auth.shops.find(shop => shop.tenant_ref === target);
      if (!selected) fail(404, 'OBJECT_NOT_FOUND');
      auth.row = await first(tx, 'UPDATE session SET tenant_id=$1,epoch=epoch+1,csrf=$2 WHERE id_hash=$3 RETURNING *',
        [target, token(), auth.row.id_hash]);
      auth.membership = selected;
      await setTenant(tx, target);
      return sessionView(tx, auth);
    },
    async route(operation, req, query, body) {
      switch (operation) {
        case 'get_auth_demo_accounts': {
          const csrf = token();
          return { status: 200, body: signer && demo.issuer && demo.secret ? personaList : [],
            headers: { 'X-CSRF-Token': csrf, 'Set-Cookie': bake(csrfCookie, fingerprint(csrf), 300) } };
        }
        case 'post_auth_demo_start':
          requireOrigin(req);
          if (!signer || !demo.issuer || !demo.secret ||
              !equal(cookie(req, csrfCookie), fingerprint(body.csrf_token)) ||
              !personas.includes(body.persona_key)) fail(403, 'CSRF_INVALID');
          return begin(body.persona_key);
        case 'get_auth_login': return begin(null);
        case 'get_auth_callback': return finish(req, query);
        case 'post_auth_logout':
          requireOrigin(req);
          return transaction(pool, null, async tx => {
            const auth = await load(tx, req, true);
            if (!equal(auth.row.csrf, body.csrf_token)) fail(403, 'CSRF_INVALID');
            await tx.query('DELETE FROM session WHERE id_hash=$1', [auth.row.id_hash]);
            return { status: 303, headers: { Location: '/', 'Set-Cookie': bake(sessionCookie, '', 0) } };
          });
      }
    },
    async grant(path, body) {
      if (!signer || typeof body.handle !== 'string' || body.handle.length > 128) fail(404, 'OBJECT_NOT_FOUND');
      return transaction(pool, null, async tx => {
        const grant = await first(tx, 'SELECT * FROM demo_grant WHERE handle_hash=$1 FOR UPDATE', [digest(body.handle)]);
        if (!grant || grant.consumed_at || grant.expires_at <= clock()) fail(404, 'OBJECT_NOT_FOUND');
        if (path.endsWith('/read')) return { status: 200, body: { ticket_jws: grant.ticket } };
        if (grant.jti !== body.jti || grant.context_digest !== body.context_digest ||
            typeof body.browser_binding !== 'string' || !equal(grant.browser_hash, fingerprint(body.browser_binding))) {
          fail(404, 'OBJECT_NOT_FOUND');
        }
        await tx.query('UPDATE demo_grant SET consumed_at=$1 WHERE handle_hash=$2', [clock(), grant.handle_hash]);
        return { status: 204 };
      });
    }
  };
}
