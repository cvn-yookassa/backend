// OrderRescue 1.4.1. Server-side adapter contracts. No browser imports.
export type Ref = string;
export type Instant = string;
export type Money = { amount_minor: number; currency: "RUB" };
export type Scope = { tenant_ref: Ref; connection_ref: Ref; environment: "test" | "live"; trace_id: Ref };
export type ReadContext = Scope & { run_ref: Ref; member_ref: Ref; policy_version: number };
export type SourceError = "TIMEOUT" | "UNAVAILABLE" | "CAPABILITY_OFF" | "SCHEMA_CHANGED" | "DENIED" | "RATE_LIMIT"
  | "MODEL_NOT_FOUND" | "MODEL_AUTH_FAILED" | "MODEL_SCHEMA_INVALID" | "SECRET_REVOKED";
export type Read<T> = { ok: true; checked_at: Instant; data: T } | { ok: false; code: SourceError; retry_after_ms?: number };
export type Dispatch<T> = { outcome: "observed"; checked_at: Instant; data: T }
  | { outcome: "rejected"; reason_code: string; definitive: true }
  | { outcome: "uncertain"; reason_code: string };
export type Page<T> = { items: T[]; next_cursor: string | null };
export type Payment = Money & { id: Ref; status: "pending" | "waiting_for_capture" | "succeeded" | "canceled"; description?: string; confirmation_url?: string };
export type Refund = Money & { id: Ref; payment_id: Ref; status: "pending" | "succeeded" | "canceled"; description?: string };
export type Invoice = Money & { id: Ref; status: string; url?: string; payment_details?: {id: Ref; status: string} };
export type Receipt = {id: Ref; status: string; kind: "payment" | "refund"};
export type FiscalLine = {line_ref: Ref; description: string; quantity: string; unit_amount: Money; vat_code: number; measure: string; payment_subject: string; payment_mode: string};
export type Fiscal = {customer: {email: string; phone?: never} | {phone: string; email?: never}; items: FiscalLine[]; internet: boolean; tax_system_code: number};
export type Attempt = Scope & {intent_id: Ref; attempt_id: Ref; approval_version: number; capability_version: number};
export interface PaymentRead {
  capabilities(scope: Scope): Promise<Read<{schema_hash: string; advertised: string[]; verified: string[]}>>;
  getPayment(scope: Scope, id: Ref): Promise<Read<Payment>>;
  listPayments(scope: Scope, query: {from: Instant; to: Instant; cursor?: string}): Promise<Read<Page<Payment>>>;
  getRefund(scope: Scope, id: Ref): Promise<Read<Refund>>;
  listRefunds(scope: Scope, payment_id: Ref, cursor?: string): Promise<Read<Page<Refund>>>;
  getInvoice(scope: Scope, id: Ref): Promise<Read<Invoice>>;
  receipts(scope: Scope, query: {payment_id: Ref; refund_id?: never} | {refund_id: Ref; payment_id?: never}, cursor?: string): Promise<Read<Page<Receipt>>>;
}
// Construct only in the payment executor. Requests contain sensitive fields in memory.
export interface PaymentWrite {
  createPayment(attempt: Attempt, input: Money & {description: string; receipt?: Fiscal}): Promise<Dispatch<Payment>>;
  createInvoice(attempt: Attempt, input: Money & {cart: {description:string;price:Money;quantity:number}[]; expires_at: Instant; receipt?: Fiscal}): Promise<Dispatch<Invoice>>;
  createRefund(attempt: Attempt, input: Money & {payment_id: Ref; description: string; receipt?: Fiscal}): Promise<Dispatch<Refund>>;
}
export type SafeFact = {fact_ref: Ref; source_code: string; fact_code: string; value: string | number | boolean};
export type ToolName = "orders_find_exceptions" | "order_get" | "stock_get" | "catalog_get" | "action_prepare" | "message_prepare";
export type SafeMessage = {role: "user" | "tool"; intent_code?: string; tool_call_id?: string; facts: SafeFact[]; slot_refs?: {customer?:Ref;phone?:Ref}};
export type JsonValue = string | number | boolean | null | JsonValue[] | {[key: string]: JsonValue};
export type ToolRequest = {name: ToolName; call_id: string; args: Record<string, JsonValue>};
export type Plan = {component: string; object_ref: Ref; evidence_refs: Ref[]; template?: string; slots?: Record<string,Ref>; primary_action?: {kind:string;target_ref:Ref}};
export type ModelContext = ReadContext & {provider_revision: Ref; model_id: string; schema_version: string; remaining_steps: number};
export interface ModelGateway {
  check(scope: Scope, revision: Ref): Promise<Read<{status:"READY"|"FAILED"; reason_code:string|null}>>;
  generate(ctx: ModelContext, messages: SafeMessage[], tools: ToolName[], schema_ref: string): Promise<Read<{kind:"calls"; calls:ToolRequest[]} | {kind:"plan"; plan:Plan}>>;
}
export interface WarehouseReader {
  get(ctx: ReadContext, binding_revision: Ref, args: {sku_ref: Ref; quantity: number}): Promise<Read<{available: boolean}>>;
}
export type ArchiveEvent = {tenant_ref: Ref; seq: number; event_ref: Ref; approval_version: number; intent_id: Ref; projection_digest: string};
export type ArchiveReceipt = ArchiveEvent & {manifest_digest: string; object_version: string; signer_key_id: string; signature: string};
export interface ArchiveVerifier {
  verify(event: ArchiveEvent, receipt: ArchiveReceipt): Promise<boolean>;
}
export interface KeyService {
  wrap(tenant_ref: Ref, field_context: string, dek: Uint8Array): Promise<{key_version: string; wrapped_dek: Uint8Array}>;
  unwrap(tenant_ref: Ref, field_context: string, key_version: string, wrapped_dek: Uint8Array): Promise<Uint8Array>;
}
export type SecretTarget = {tenant_ref: Ref; environment: "test" | "live"; binding_revision: Ref; endpoint_ref: Ref; credential_slot: string};
export interface SecretResolver {
  resolve(target: SecretTarget): Promise<{secret_version: Ref; secret: Uint8Array}>;
}
export interface DeliveryAdapter {
  send(scope: Scope, delivery_id: Ref, destination: string, body: string): Promise<Dispatch<{provider_ref: Ref; state:"ACCEPTED"|"DELIVERED"}>>;
  receipt(scope: Scope, delivery_id: Ref): Promise<Read<{provider_ref: Ref; state:"ACCEPTED"|"DELIVERED"|"FAILED"|"UNKNOWN"}>>;
}
