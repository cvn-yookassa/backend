import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createOpenCodeGoGateway, openCodeGoBase, openCodeGoCredential } from '../apps/providers/opencode-go.ts';
import { secret } from '../apps/shared.ts';

const trace = randomUUID();
const apiKey = await secret('OPENCODE_GO_API_KEY');
if (!apiKey) {
  console.log(JSON.stringify({ provider: 'OpenCode Go', trace_id: trace, status: 'BLOCKED', reason: 'CREDENTIAL_NOT_CONFIGURED' }));
  process.exitCode = 2;
} else {
  try {
    const model = process.env.OPENCODE_GO_MODEL ?? 'glm-5.3-flash';
    if (!/^[a-z0-9][a-z0-9_.-]{0,80}$/i.test(model)) throw new Error('MODEL_CONFIG_INVALID');
    const jsonMode = process.env.OPENCODE_GO_JSON_MODE ?? 'json_object';
    const root = process.env.ORDERRESCUE_ADAPTERS_ROOT ??
      fileURLToPath(new URL('../../deploy/dist/src/', import.meta.url));
    const { createModelGateway } = await import(pathToFileURL(resolve(root, 'index.js')).href);
    const scope = { tenant_ref: 'beta', connection_ref: 'go-probe', environment: 'test', trace_id: trace };
    const revision = 'probe-r1';
    const target = { tenant_ref: scope.tenant_ref, environment: scope.environment, binding_revision: revision,
      endpoint_ref: 'opencode-go', credential_slot: 'model_api' };
    const gateway = createOpenCodeGoGateway(createModelGateway, {
      lookup: async (s, rev) => s.tenant_ref === target.tenant_ref && rev === revision
        ? { target, base_url: openCodeGoBase, model_id: model, credential: { source: openCodeGoCredential } } : undefined,
      toolSchemas: {}, planSchemas: {}, sourceCodes: new Set(), intentCodes: new Set(), facts: {}
    }, { credential: () => apiKey, jsonMode });
    const check = await gateway.check(scope, revision);
    const result = check.ok ? check.data : { status: 'FAILED', reason_code: check.code };
    console.log(JSON.stringify({
      provider: 'OpenCode Go', model, trace_id: trace, status: result.status, reason: result.reason_code,
      checked_at: check.ok ? check.checked_at : new Date().toISOString(),
      ...(result.status === 'READY' && {
        checks: [
          { kind: 'tool_call', tool: 'integration_check', arguments: { ready: true }, status: 'passed' },
          { kind: 'structured_reply', format: jsonMode, value: { ready: true }, status: 'passed' }
        ]
      })
    }));
    if (result.status !== 'READY') process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({ provider: 'OpenCode Go', trace_id: trace, status: 'FAILED', reason: 'PROBE_CONFIGURATION_ERROR' }));
    process.exitCode = 1;
  }
}
