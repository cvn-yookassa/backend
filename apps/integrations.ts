import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { makeBox, openEnvelope } from './boxes.ts';
import { canonical, digest, fail, first, getConfig, iso, secret, transaction } from './shared.ts';
import type { PaymentRead } from '../packages/contracts/ports.ts';
import { archiveVerifier } from './workers/executor.ts';
import { fileOrderSource } from './source-files.ts';
import { createOpenCodeGoGateway, isOpenCodeGoEndpoint, openCodeGoCredential } from './providers/opencode-go.ts';
import { fiscalClient } from './fiscal-rpc.ts';

const unavailable = () => ({ ok: false, code: 'UNAVAILABLE' });
export function readProxy(url, token): PaymentRead {
  async function request(scope, method, args = {}) {
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...scope, method, ...args }) });
      return response.ok ? await response.json() : unavailable();
    } catch { return unavailable(); }
  }
  return {
    capabilities: scope => request(scope, 'capabilities'),
    getPayment: (scope, id) => request(scope, 'getPayment', { id }),
    listPayments: (scope, args) => request(scope, 'listPayments', args),
    getRefund: (scope, id) => request(scope, 'getRefund', { id }),
    listRefunds: (scope, id, cursor) => request(scope, 'listRefunds', { id, cursor }),
    getInvoice: (scope, id) => request(scope, 'getInvoice', { id }),
    receipts: (scope, filter, cursor) => request(scope, 'receipt', {
      id: filter.refund_id ?? filter.payment_id, kind: filter.refund_id ? 'refund' : 'payment', cursor
    })
  };
}

export async function configuredBox(name) {
  const value = await secret(name);
  if (!value) return null;
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('ENCRYPTION_KEY_INVALID');
  return makeBox(Buffer.from(value, 'hex'));
}

export async function seedKeys() {
  const root = process.env.ORDERRESCUE_ADAPTERS_ROOT;
  if (!root || !process.env.BAO_URL || !process.env.BAO_WRAP_TOKEN_FILE) return null;
  const adapters = await import(pathToFileURL(resolve(root, 'index.js')).href);
  return adapters.createKeyService({ url: process.env.BAO_URL, token: () => secret('BAO_WRAP_TOKEN') }, 'protected');
}

export async function fiscalOpenKeys() {
  const root = process.env.ORDERRESCUE_ADAPTERS_ROOT;
  if (!root || !process.env.BAO_URL || !process.env.BAO_OPEN_TOKEN_FILE) return null;
  const adapters = await import(pathToFileURL(resolve(root, 'index.js')).href);
  return adapters.createKeyService({ url: process.env.BAO_URL, token: () => secret('BAO_OPEN_TOKEN') }, 'protected');
}

export async function financeKeys() {
  const root = process.env.ORDERRESCUE_ADAPTERS_ROOT;
  const url = process.env.BAO_URL;
  if (!root || !url || !process.env.BAO_FINANCE_TOKEN_FILE) return null;
  const adapters = await import(pathToFileURL(resolve(root, 'index.js')).href);
  function forTenant(tenant) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenant)) throw new Error('FINANCE_TENANT_INVALID');
    return adapters.createKeyService({ url, token: () => secret('BAO_FINANCE_TOKEN') }, 'finance-' + tenant);
  }
  return {
    wrap: (tenant, context, dek) => forTenant(tenant).wrap(tenant, context, dek),
    unwrap: (tenant, context, version, wrapped) => forTenant(tenant).unwrap(tenant, context, version, wrapped)
  };
}

function origins(name: string) {
  return new Set((process.env[name] ?? '').split(',').map(value => value.trim()).filter(Boolean)
    .map(value => new URL(value).origin));
}

const refSchema = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' };
const planSchema = { type: 'object', additionalProperties: false, required: ['component','object_ref','evidence_refs'],
  properties: { component: { enum: ['fact_card','case_list'] }, object_ref: refSchema,
    evidence_refs: { type: 'array', maxItems: 64, items: refSchema } } };

export async function integrationSettings(role, pool, clock) {
  const configPath = process.env.APPLICATION_BINDINGS_FILE;
  const config = configPath ? JSON.parse(await readFile(configPath, 'utf8')) : {};
  const root = process.env.ORDERRESCUE_ADAPTERS_ROOT;
  const load = name => import(pathToFileURL(resolve(root, name + '.js')).href);
  const pkg = root ? await load('index') : null;
  const box = await configuredBox('APP_CONFIG_KEY');
  const linkBox = await configuredBox('APP_LINK_KEY');
  const fiscalBox = role === 'payment-worker' && await configuredBox('APP_FISCAL_TRANSPORT_KEY');
  const readerUrl = process.env.PAYMENT_READER_URL;
  const readerToken = await secret('PAYMENT_READER_AUTH');
  const paymentPem = await secret('ARCHIVE_PUBLIC_KEY');
  const bao = process.env.BAO_URL;
  const modelOrigins = origins('MODEL_ALLOWED_ORIGINS');
  const warehouseOrigins = origins('WAREHOUSE_ALLOWED_ORIGINS');
  const paymentOrigins = origins('PAYMENT_ALLOWED_ORIGINS');
  const deliveryOrigins = origins('DELIVERY_ALLOWED_ORIGINS');
  const scope = (tenant, trace = 'integration-check') => ({ tenant_ref: tenant, connection_ref: tenant + '-payment',
    environment: 'test', trace_id: trace });
  const targets = config.secrets ?? [];
  const sameTarget = (key, value) => Object.entries(key).every(([k,v]) => value[k] === v);
  const resolver = pkg && bao && pkg.createSecretResolver({ url: bao, token: () => secret('BAO_TOKEN') },
    async target => targets.find(item => sameTarget(target, item)));

  let writer;
  let paymentRead = readerUrl && readerToken ? readProxy(readerUrl, readerToken) : null;
  if (role === 'payment-worker' && pkg && resolver && config.payment?.length) {
    const bindings = config.payment.map(item => ({ ...item, confirmationOrigins: new Set(item.confirmationOrigins ?? []) }));
    writer = (await load('payment-write')).createPaymentWrite({ bindings, origins: paymentOrigins, secrets: resolver });
    paymentRead = pkg.createPaymentRead({ bindings: config.paymentRead?.map(item => ({ ...item,
      confirmationOrigins: new Set(item.confirmationOrigins ?? []) })) ?? bindings, origins: paymentOrigins, secrets: resolver });
  }

  const modelOptions = {
    origins: modelOrigins, toolSchemas: { order_get: { type: 'object', additionalProperties: false,
      properties: { order_ref: refSchema } } }, planSchemas: { diagnosis_v1: planSchema },
    intentCodes: new Set(['scan_exceptions']), sourceCodes: new Set(['orders','payments']),
    facts: { STORE_PAYMENT_STATE: new Set(['paid','waiting']), REFUND_REQUESTED: 'boolean',
      PAYMENT_STATE: new Set(['pending','waiting_for_capture','succeeded','canceled']) }
  };
  function modelGateway(lookup) {
    return pkg && pkg.createModelGateway({ ...modelOptions, lookup,
      secrets: { async resolve(target) {
        const binding = await lookup(target, target.binding_revision);
        const boxRef = binding?.credential;
        if (!binding || !box || !boxRef) throw new Error('SECRET_REVOKED');
        const context = 'model:' + target.tenant_ref + ':' + boxRef.revision;
        const value = box.open(context, boxRef.envelope);
        return { secret_version: digest(canonical(boxRef)), secret: Buffer.from(value) };
      } }
    });
  }
  function modelBinding(tenant, revision, endpoint) {
    return {
      target: { tenant_ref: tenant, environment: 'test', binding_revision: revision.provider_id + ':' + revision.revision,
        endpoint_ref: endpoint.endpoint_ref, credential_slot: 'model_api' },
      base_url: endpoint.base_url, model_id: revision.model_id, credential: revision.credential_ref
    };
  }
  const findModel = async (s, revision) => transaction(pool, s.tenant_ref, async tx => {
    const row = (await getConfig(tx, 'provider:' + revision)).value;
    if (!row || row.status !== 'READY') return;
    const endpoint = (await getConfig(tx, 'endpoint:' + row.endpoint_ref)).value;
    if (endpoint) return modelBinding(s.tenant_ref, row, endpoint);
  });
  const openCodeGo = lookup => pkg && createOpenCodeGoGateway(pkg.createModelGateway, { ...modelOptions, lookup },
    { jsonMode: process.env.OPENCODE_GO_JSON_MODE ?? 'json_object' });
  const standardModels = modelGateway(findModel);
  const goModels = openCodeGo(findModel);
  const model = pkg && {
    async generate(ctx, ...args) {
      const active = await findModel(ctx, ctx.provider_revision);
      if (!active) return { ok: false, code: 'SECRET_REVOKED' };
      return (isOpenCodeGoEndpoint(active.base_url) ? goModels : standardModels).generate(ctx, ...args);
    }
  };

  async function warehouse(ctx, skill, order, checkOnly = false) {
    if (!pkg || !resolver) return unavailable();
    const binding = checkOnly ? skill.bindings?.warehouse_api : skill.active_bindings?.warehouse_api;
    const selected = config.warehouse?.find(item => item.tenant_ref === ctx.tenant && item.name === binding?.name &&
      item.source === binding.source);
    if (!selected) return unavailable();
    const service = pkg.createWarehouseReader({ lookup: async () => ({ base_url: selected.url, target: selected.target }),
      origins: warehouseOrigins, secrets: resolver });
    return service.get({ ...scope(ctx.tenant, ctx.trace), run_ref: ctx.runId ?? 'check',
      member_ref: ctx.member, policy_version: 1 }, selected.target.binding_revision,
      { sku_ref: order?.sku_ref ?? selected.test_sku, quantity: 1 });
  }
  const delivery = pkg && bao && role === 'protected-data' && pkg.createDelivery({
    binding: async s => {
      const binding = config.delivery?.find(item => item.target.tenant_ref === s.tenant_ref);
      if (!binding) throw new Error('CAPABILITY_OFF');
      return { url: binding.url, target: binding.target };
    },
    origins: deliveryOrigins, secrets: pkg.createSecretResolver({ url: bao, token: () => secret('BAO_DELIVERY_TOKEN') },
      async target => targets.find(item => sameTarget(target, item)))
  });
  const readKeys = pkg && bao && role === 'protected-data' &&
    pkg.createKeyService({ url: bao, token: () => secret('BAO_OPEN_TOKEN') }, 'protected');

  const sourceModule = process.env.ORDER_SOURCE_MODULE
    ? await import(pathToFileURL(resolve(process.env.ORDER_SOURCE_MODULE)).href)
    : config.orders?.length ? fileOrderSource(config.orders) : null;
  return {
    paymentRead, paymentWrite: writer, archive: paymentPem ? archiveVerifier(paymentPem, process.env.ARCHIVE_SIGNER_ID) : null,
    model, warehouse,
    endpointAllowed: url => isOpenCodeGoEndpoint(url.href) || (url.protocol === 'https:' &&
      !url.username && !url.password && !url.search && !url.hash && modelOrigins.has(url.origin)),
    async checkConnection(tenant, input, now) {
      const payment = await paymentRead?.capabilities(scope(tenant));
      const codes = { create_payment: 'ISSUE_PAYMENT', create_invoice: 'ISSUE_INVOICE', create_refund: 'REFUND',
        get_payment: 'PAYMENT_READ', list_receipts: 'RECEIPTS' };
      const capabilities = payment?.ok ? payment.data.advertised.filter(name => codes[name]).map(name => ({
        code: codes[name], advertised: true, verified: payment.data.verified.includes(name),
        checked_at: iso(now()), reason_code: payment.data.verified.includes(name) ? 'VERIFIED' : 'TEST_PENDING'
      })) : [];
      const shop = await sourceModule?.check?.(tenant, input);
      return { mapping_errors: shop?.mapping_errors ?? ['ORDER_SOURCE_UNAVAILABLE'],
        schema_hash: payment?.ok ? payment.data.schema_hash : digest('unavailable'), capabilities };
    },
    async storeCredential(tenant, provider, revision, value, endpoint) {
      if (isOpenCodeGoEndpoint(endpoint.base_url)) {
        if (value !== openCodeGoCredential) fail(422, 'OPENCODE_GO_CREDENTIAL_REFERENCE_REQUIRED', 'credential');
        return { source: openCodeGoCredential };
      }
      if (!box || value.length > 8192) fail(422, 'CREDENTIAL_STORAGE_UNAVAILABLE', 'credential');
      const code = provider + ':' + revision;
      return { revision: code, envelope: box.seal('model:' + tenant + ':' + code, value) };
    },
    async checkProvider(tenant, revision, endpoint) {
      const binding = modelBinding(tenant, revision, endpoint);
      const lookup = async () => binding;
      const gateway = isOpenCodeGoEndpoint(endpoint.base_url) ? openCodeGo(lookup) : modelGateway(lookup);
      const result = await gateway?.check(scope(tenant), binding.target.binding_revision);
      return result?.ok ? result.data : { status: 'FAILED', reason_code: result?.code ?? 'UNAVAILABLE' };
    },
    checkWarehouse: (ctx, skill) => warehouse(ctx, skill, null, true),
    readOrders: sourceModule?.readOrders,
    freshOrder: sourceModule?.freshOrder,
    requiresFiscal: (tenant, connection) => Boolean([...(config.fiscalRequired ?? []), ...(config.payment ?? [])]
      .some(binding => binding.tenant_ref === tenant && (binding.connection_ref ?? connection) === connection &&
        binding.requires_fiscal === true)),
    resolveFiscal: fiscalBox ? fiscalClient(fiscalBox, process.env.FISCAL_INTERNAL_URL) : undefined,
    proveCreation: (ctx, intent, payment) => sourceModule?.proveCreation?.(ctx, intent, payment, paymentRead) ?? false,
    invoiceInput: (ctx, intent) => sourceModule?.invoiceInput?.(ctx, intent) ?? null,
    verifyCandidate: (ctx, intent, candidate, s) => sourceModule?.verifyCandidate?.(ctx, intent, candidate, s) ?? false,
    fixOrder: (ctx, intent, payment) => sourceModule?.fixOrder?.(ctx, intent, payment) ??
      { outcome: 'rejected', definitive: true, reason_code: 'CAPABILITY_OFF' },
    readFixedOrder: (ctx, intent) => sourceModule?.readFixedOrder?.(ctx, intent) ?? unavailable(),
    async sendDelivery(ctx, intent) {
      const rejected = { outcome: 'rejected', definitive: true, reason_code: 'CAPABILITY_OFF' };
      if (!readKeys || !linkBox || !delivery || intent.preview.template_id !== 'payment_ready') return rejected;
      const snapshot = await transaction(pool, ctx.tenant, tx => first(tx, `SELECT p.id,p.version,p.envelope,
        l.envelope AS link,i.link_expires_at,i.link_ready FROM order_snapshot o JOIN pii_subject p
        ON (p.tenant_id,p.id)=(o.tenant_id,o.subject_ref) JOIN action_intent i
        ON (i.tenant_id,i.order_id)=(o.tenant_id,o.id) JOIN protected_link l
        ON (l.tenant_id,l.intent_id)=(i.tenant_id,i.id) WHERE o.id=$1 AND i.id=$2`,
        [intent.order_id, intent.source_intent_id]));
      if (!snapshot?.link_ready || snapshot.link_expires_at <= clock() || snapshot.version !== intent.subject_version) return rejected;
      const context = snapshot.id + ':' + snapshot.version;
      const link = linkBox.open('link:' + ctx.tenant + ':' + intent.source_intent_id, snapshot.link);
      const subject = await openEnvelope(readKeys, ctx.tenant, context, snapshot.envelope);
      if (typeof subject.phone !== 'string' || !/^\+[1-9]\d{10,14}$/.test(subject.phone) ||
          typeof link !== 'string' || new URL(link).protocol !== 'https:') return rejected;
      const latest = await transaction(pool, ctx.tenant, tx => first(tx, 'SELECT version FROM pii_subject WHERE id=$1', [snapshot.id]));
      if (latest?.version !== snapshot.version) return rejected;
      return delivery.send(scope(ctx.tenant, ctx.trace), intent.attempt_ref, subject.phone,
        'Заказ ' + intent.preview.order_ref + ' готов к оплате. Ссылка: ' + link);
    },
    deliveryReceipt: (ctx, intent) => delivery?.receipt(scope(ctx.tenant, ctx.trace), intent.attempt_ref) ?? unavailable()
  };
}
