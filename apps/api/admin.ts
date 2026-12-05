import { audit, canonical, digest, fail, first, getConfig, iso, match, object, putConfig, ref } from '../shared.ts';
import { catalog, executeGraph, refundApproved, validateGraph } from '../graph.ts';
import { success } from './contract.ts';

const toolPackage = 'warehouse-availability@1.0.0';
const skillDefault = { id: 'warehouse', package: toolPackage, draft_revision: 0,
  active_revision: null, checked: false, capability_version: 1 };
const publicSkill = ({ id, package: name, draft_revision, active_revision, checked, capability_version }) =>
  ({ id, package: name, draft_revision, active_revision, checked, capability_version });
const publicProvider = ({ provider_id, revision, status, model_id, endpoint_ref, has_credential }) =>
  ({ provider_id, revision, status, model_id, endpoint_ref, has_credential });
const allowedRefs = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const fromRows = async (tx, prefix) => (await tx.query(
  'SELECT value FROM config WHERE key LIKE $1 ORDER BY key', [prefix + ':%'])).rows.map(row => row.value);

async function checkedConnection(ctx) {
  const b = ctx.body;
  if (b.environment !== 'test' || !['alpha','beta','alpha_json','beta_csv'].includes(b.preset) ||
      !allowedRefs.test(b.source_ref)) fail(422, 'INVALID_FIELD', 'preset');
  const capabilities = await ctx.integrations.checkConnection(ctx.tenant, b, ctx.clock);
  const check = { check_ref: ref(), mapping_errors: capabilities.mapping_errors,
    capabilities: capabilities.capabilities, schema_hash: capabilities.schema_hash, checked_at: iso(ctx.clock()) };
  await putConfig(ctx, 'connection-check:' + check.check_ref, { check, preset: b.preset, source_ref: b.source_ref }, 0);
  return success(check);
}

export async function configuration(ctx) {
  const b = ctx.body;
  switch (ctx.operation) {
    case 'post_v1_connections_check': return checkedConnection(ctx);
    case 'get_v1_profiles': {
      const row = await getConfig(ctx.tx, 'profile');
      return success({ profile: row.value?.profile ?? null, settings: row.value?.settings ?? null }, 200, row.version || null);
    }
    case 'post_v1_profiles': {
      const current = await getConfig(ctx.tx, 'profile');
      match(ctx.req, current.version);
      const row = object((await getConfig(ctx.tx, 'connection-check:' + b.check_ref)).value);
      if (row.preset !== b.preset || row.check.mapping_errors.length || row.check.checked_at < iso(new Date(+ctx.clock() - 1800000))) {
        fail(409, 'CHECK_REQUIRED');
      }
      try { new Intl.DateTimeFormat('en', { timeZone: b.timezone }); }
      catch { fail(422, 'INVALID_FIELD', 'timezone'); }
      const sourceStates = new Set(b.status_map.map(entry => entry.source));
      if (sourceStates.size !== b.status_map.length || b.status_map.some(entry =>
          !allowedRefs.test(entry.source) || !allowedRefs.test(entry.target))) fail(422, 'INVALID_FIELD', 'status_map');
      const profile = { profile_id: current.value?.profile.profile_id ?? ref(), version: current.version + 1,
        active: true, capabilities: row.check.capabilities };
      await putConfig(ctx, 'profile', { profile, settings: b, source_ref: row.source_ref,
        capability_version: current.version + 2 }, current.version);
      await audit(ctx, 'profile.published');
      return success(profile, 201, profile.version);
    }
    case 'put_v1_evidence_policy': {
      const row = await getConfig(ctx.tx, 'evidence-policy', { depth: 10 });
      match(ctx.req, row.version + 1);
      const version = 1 + await putConfig(ctx, 'evidence-policy', b, row.version);
      await audit(ctx, 'evidence.policy_changed');
      return success({ ...b, version }, 200, version);
    }
    case 'post_v1_dashboard_revisions': {
      const row = await getConfig(ctx.tx, 'dashboard');
      match(ctx.req, row.version);
      const allowed = b.spec.widgets.every(widget => /^[a-z][a-z0-9_]{0,63}$/.test(widget.kind) &&
        /^[a-z][a-z0-9_]{0,63}$/.test(widget.metric_code) && /^[a-z][a-z0-9_]{0,63}$/.test(widget.view_kind));
      if (!allowed || b.spec.schema_version !== 1 || b.spec.widgets.length > 12) fail(422, 'INVALID_FIELD', 'spec');
      const revision = await putConfig(ctx, 'dashboard', b.spec, row.version);
      await audit(ctx, 'dashboard.published');
      return success({ dashboard_id: 'dashboard_' + ctx.tenant, revision }, 201, revision);
    }
  }
}

export async function providers(ctx) {
  const b = ctx.body;
  const { id, rev } = ctx.params;
  const getRevision = async (providerId, version) =>
    object((await getConfig(ctx.tx, 'provider:' + providerId + ':' + version)).value);
  switch (ctx.operation) {
    case 'get_v1_ai_providers': {
      const endpoints = await fromRows(ctx.tx, 'endpoint');
      const revisions = await fromRows(ctx.tx, 'provider');
      const active = await getConfig(ctx.tx, 'active-provider');
      const binding_version = active.version + 1;
      return success({ endpoints, profiles: revisions.map(publicProvider), active_revision: active.value,
        binding_version }, 200, binding_version);
    }
    case 'post_v1_ai_endpoints': {
      let url;
      try { url = new URL(b.base_url); } catch { fail(422, 'INVALID_FIELD', 'base_url'); }
      if (!ctx.integrations.endpointAllowed(url)) fail(422, 'ENDPOINT_NOT_ALLOWED', 'base_url');
      const endpoint = { endpoint_ref: ref(), base_url: url.href, environment: 'test' };
      await putConfig(ctx, 'endpoint:' + endpoint.endpoint_ref, endpoint, 0);
      await audit(ctx, 'ai.endpoint_registered');
      return success(endpoint, 201);
    }
    case 'post_v1_ai_providers':
    case 'post_v1_ai_providers_id_revisions': {
      const endpoint = object((await getConfig(ctx.tx, 'endpoint:' + b.endpoint_ref)).value);
      if (!allowedRefs.test(b.model_id)) fail(422, 'INVALID_FIELD', 'model_id');
      const provider_id = id ?? ref();
      const head = await getConfig(ctx.tx, 'provider-head:' + provider_id);
      if (id && !head.version) fail(404, 'OBJECT_NOT_FOUND');
      if (id && ctx.req.headers['if-match']) match(ctx.req, head.version);
      const revision = head.version + 1;
      const previous = head.version ? await getRevision(provider_id, head.version) : null;
      const credential = b.credential
        ? await ctx.integrations.storeCredential(ctx.tenant, provider_id, revision, b.credential, endpoint)
        : previous?.endpoint_ref === b.endpoint_ref ? previous.credential_ref : null;
      if (!credential) fail(422, 'INVALID_FIELD', 'credential');
      const record = { provider_id, revision, status: 'UNCHECKED', model_id: b.model_id,
        endpoint_ref: endpoint.endpoint_ref, has_credential: true, credential_ref: credential };
      await putConfig(ctx, 'provider-head:' + provider_id, { revision }, head.version);
      await putConfig(ctx, 'provider:' + provider_id + ':' + revision, record, 0);
      await audit(ctx, 'ai.provider_revision_created');
      return success(publicProvider(record), 201, revision);
    }
    case 'post_v1_ai_providers_id_revisions_rev_check': {
      const key = 'provider:' + id + ':' + rev;
      const row = await getConfig(ctx.tx, key);
      const revision = object(row.value);
      const endpoint = object((await getConfig(ctx.tx, 'endpoint:' + revision.endpoint_ref)).value);
      const result = await ctx.integrations.checkProvider(ctx.tenant, revision, endpoint);
      const check_ref = ref();
      await putConfig(ctx, key, { ...revision, status: result.status, check_ref }, row.version);
      await audit(ctx, 'ai.provider_checked');
      return success({ status: result.status, check_ref, reason_code: result.reason_code ?? null });
    }
    case 'put_v1_ai_active_provider':
    case 'delete_v1_ai_active_provider': {
      const row = await getConfig(ctx.tx, 'active-provider');
      match(ctx.req, row.version + 1);
      const isDelete = ctx.operation === 'delete_v1_ai_active_provider';
      if (!isDelete && (await getRevision(b.provider_id, b.revision)).status !== 'READY') fail(409, 'CHECK_REQUIRED');
      const binding_version = 1 + await putConfig(ctx, 'active-provider', isDelete ? null : b, row.version);
      await audit(ctx, isDelete ? 'ai.provider_deactivated' : 'ai.provider_activated');
      return isDelete ? { status: 204 } : success({ active_revision: b, binding_version }, 200, binding_version);
    }
  }
}

export async function flows(ctx) {
  if (ctx.params.key !== 'order_triage') fail(404, 'OBJECT_NOT_FOUND');
  const b = ctx.body;
  const state = await getConfig(ctx.tx, 'flow', { draft: null, published: null });
  const value = state.value;
  const skill = (await getConfig(ctx.tx, 'skill', skillDefault)).value;
  const skillEnabled = skill.active_revision !== null;
  switch (ctx.operation) {
    case 'get_v1_response_flows_key': {
      const samples = (await ctx.tx.query('SELECT id AS snapshot_ref,order_ref FROM order_snapshot ORDER BY order_ref LIMIT 12')).rows;
      return success({ key: ctx.params.key, draft: value.draft, published: value.published,
        catalog: catalog(skillEnabled), test_snapshots: samples }, 200, value.draft?.revision ?? null);
    }
    case 'put_v1_response_flows_key_draft': {
      match(ctx.req, value.draft?.revision ?? 0);
      validateGraph(b.definition, skillEnabled, b.layout);
      const draft = { revision: (value.draft?.revision ?? 0) + 1, definition: b.definition, layout: b.layout ?? [] };
      await putConfig(ctx, 'flow', { ...value, draft, preview: null }, state.version);
      return success(draft, 200, draft.revision);
    }
    case 'post_v1_response_flows_key_preview': {
      if (!value.draft || value.draft.revision !== b.draft_revision) fail(409, 'CHECK_REQUIRED');
      validateGraph(value.draft.definition, skillEnabled, value.draft.layout);
      const order = object(await first(ctx.tx, 'SELECT * FROM order_snapshot WHERE id=$1', [b.snapshot_ref]));
      const preview_id = ref();
      const definition_hash = digest(canonical(value.draft.definition));
      const result = await executeGraph(value.draft.definition, async read => {
        if (read === 'order') return { refund_requested: Boolean(await first(ctx.tx,
          'SELECT id FROM refund_request WHERE order_id=$1 AND active LIMIT 1', [order.id])) };
        if (read === 'audit') return { refund_approved: await refundApproved(ctx.tx, order.id, 2147483647) };
        if (!skillEnabled) return null;
        const output = await ctx.integrations.warehouse(ctx, skill, order);
        return output?.ok ? { warehouse_available: output.data.available } : null;
      });
      const preview = { preview_id, definition_hash, skill_version: skill.capability_version };
      await putConfig(ctx, 'flow', { ...value, preview }, state.version);
      return success({ preview_id, definition_hash, ...result, ui: { ui_version: 'ui.v1', component: 'fact_card' } });
    }
    case 'post_v1_response_flows_key_publish': {
      if (!value.draft || value.draft.revision !== b.draft_revision ||
        (value.published?.revision ?? 0) !== b.expected_published_revision) fail(412, 'VERSION_CHANGED');
      if (value.preview?.preview_id !== b.preview_id || value.preview.definition_hash !== digest(canonical(value.draft.definition)) ||
          value.preview.skill_version !== skill.capability_version) fail(409, 'CHECK_REQUIRED');
      validateGraph(value.draft.definition, skillEnabled, value.draft.layout);
      const published = value.draft;
      await putConfig(ctx, 'flow', { ...value, published, preview: null }, state.version);
      await putConfig(ctx, 'flow-version:' + published.revision, published, 0);
      await audit(ctx, 'flow.published');
      return success(published, 201, published.revision);
    }
    case 'get_v1_response_flows_key_versions':
      return success((await fromRows(ctx.tx, 'flow-version')).sort((a,b) => b.revision - a.revision));
  }
}

export async function skills(ctx) {
  if (ctx.params.id && ctx.params.id !== 'warehouse') fail(404, 'OBJECT_NOT_FOUND');
  const row = await getConfig(ctx.tx, 'skill', skillDefault);
  const state = row.value;
  const b = ctx.body;
  switch (ctx.operation) {
    case 'get_v1_skills': return success([publicSkill(state)]);
    case 'put_v1_skills_id_draft': {
      match(ctx.req, state.draft_revision);
      if (b.package !== toolPackage || !allowedRefs.test(b.bindings.warehouse_api.name)) fail(422, 'INVALID_FIELD', 'package');
      const update = { ...state, draft_revision: state.draft_revision + 1, checked: false, check_ref: null, bindings: b.bindings };
      await putConfig(ctx, 'skill', update, row.version);
      return success(publicSkill(update), 200, update.draft_revision);
    }
    case 'post_v1_skills_id_check': {
      if (b.draft_revision !== state.draft_revision || !state.draft_revision) fail(412, 'VERSION_CHANGED');
      const check_ref = ref();
      const output = await ctx.integrations.checkWarehouse(ctx, state);
      const status = output?.ok ? 'READY' : 'FAILED';
      await putConfig(ctx, 'skill', { ...state, checked: status === 'READY', check_ref }, row.version);
      await audit(ctx, 'warehouse.checked');
      return success({ check_ref, status, reason_code: output?.ok ? null : output?.code ?? 'UNAVAILABLE' });
    }
    case 'post_v1_skills_id_enable':
    case 'post_v1_skills_id_disable': {
      match(ctx.req, state.capability_version);
      const enable = ctx.operation.endsWith('_enable');
      if (enable && (!state.checked || b.check_ref !== state.check_ref || b.draft_revision !== state.draft_revision)) {
        fail(409, 'CHECK_REQUIRED');
      }
      const update = { ...state, active_revision: enable ? state.draft_revision : null,
        active_bindings: enable ? state.bindings : null, capability_version: state.capability_version + 1 };
      await putConfig(ctx, 'skill', update, row.version);
      await audit(ctx, enable ? 'warehouse.enabled' : 'warehouse.disabled');
      return success(publicSkill(update), 200, update.capability_version);
    }
  }
}
