/**
 * Check: every configured LLM provider endpoint is reachable
 * (AGT-1308 AC1, AC5).
 *
 * THIS CHECK SENDS NO CORTEX CONTENT. It is a liveness probe: an
 * unauthenticated GET of the provider's `/models` listing, with no prompt, no
 * memory text and no file contents in the request — and deliberately without
 * the provider's API key, since any HTTP response at all (including 401 or
 * 404) already proves the server answered. "Reachable" means the TCP/TLS
 * conversation completed, nothing more.
 *
 * WARN, NOT FAIL, WHEN A FALLBACK IS CONFIGURED. Pointing an operation at a
 * local server that is only sometimes up is a legitimate setup (the work Mac
 * runs an operation against a local model that is often down), and
 * `cortex.llm.fallback` is precisely the user saying "I know, go elsewhere".
 * Failing that machine's `think doctor` would train people to ignore the exit
 * code. Without a fallback there is nowhere for the work to go, so it fails.
 */

import { fetch as undiciFetch } from 'undici';
import { getConfig } from '../config.js';
import { effectiveLlmConfig } from '../team-settings.js';
import {
  OPERATION_DEFAULT_MODELS,
  describeOperationTarget,
  resolveLocalConfig,
  resolveRegistry,
  type ModelledOperation,
  type OperationTarget,
  type ResolvedProvider,
} from '../llm/router.js';
import { resolveThinkApiKey } from '../api-key.js';
import { sanitizeForLog } from '../sanitize.js';
import { DEFAULT_TIMEOUT_MS } from '../llm/openai-compatible.js';
import { result, plural, type CheckResult } from './types.js';

export const LLM_PROVIDERS_CHECK_ID = 'llm-providers';

/**
 * Liveness probe deadline. Deliberately short and unrelated to a provider's
 * `timeoutMs` (15 minutes by default, sized for a 27B model's prefill): this
 * asks only whether something is listening, and `think doctor` must never
 * hang on a black-holed address.
 */
export const PROBE_TIMEOUT_MS = 3_000;

/** One provider's probe outcome. `skipped` covers transports with no
 *  liveness endpoint to ask. */
export interface ProviderProbe {
  name: string;
  status: 'reachable' | 'unreachable' | 'skipped';
  detail: string;
}

export interface LlmProvidersOptions {
  /** Providers to probe. Defaults to the configured registry (see below). */
  providers?: ResolvedProvider[];
  /**
   * Whether `cortex.llm.fallback` names somewhere to go. `'skip'` is not a
   * fallback — it means "leave the work pending" — so it does not soften the
   * status.
   */
  hasFallback?: boolean;
  /** Probe seam. Tests MUST inject; the default opens a real connection. */
  probe?: (provider: ResolvedProvider, timeoutMs: number) => Promise<ProviderProbe>;
  /** Per-probe deadline in ms. */
  timeoutMs?: number;
  /**
   * What each operation will call. Defaults to the configured routing in
   * registry mode, and to none otherwise (with no registry every operation
   * uses its built-in model, and there is nothing a user could have set).
   */
  targets?: OperationTarget[];
  /** Model seam. Tests MUST inject; the default makes one GET of the Models API. */
  checkModel?: (model: string, timeoutMs: number) => Promise<ModelCheck>;
  /**
   * The request form the running daemon is on per model, in words. Tests MUST
   * inject; the default asks the daemon's `status` and never starts one.
   */
  requestForms?: () => Promise<Record<string, string>>;
}

/** Whether Anthropic knows a configured model id, as far as could be told. */
export type ModelCheck =
  | { status: 'found' }
  | { status: 'missing' }
  | { status: 'unchecked'; reason: string };

/**
 * Reachability of each configured provider, then what each operation will
 * actually call (think-cli#127): the provider and the model id that is sent,
 * and a warning when an `anthropic` provider names a model Anthropic does not
 * know. Such a model is never swapped for another; calls to it fail and the
 * entries stay pending, so this is where the user is told.
 */
export async function checkLlmProviders(
  options: LlmProvidersOptions = {},
): Promise<CheckResult> {
  const base = await checkReachability(options);
  const targets = options.targets ?? configuredTargets();
  if (targets.length === 0) return base;

  const checkModel = options.checkModel ?? checkAnthropicModel;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const missing: string[] = [];
  const unchecked: string[] = [];
  const seen = new Set<string>();
  // Operations sent to a model a provider names (never a built-in id).
  const configured = targets.filter((t) => t.kind === 'anthropic' && t.modelSource === 'provider');
  for (const target of configured) {
    if (seen.has(target.model)) continue;
    seen.add(target.model);
    const outcome = await checkModel(target.model, timeoutMs);
    if (outcome.status === 'unchecked') unchecked.push(`${safe(target.model)} (${outcome.reason})`);
    if (outcome.status !== 'missing') continue;
    const using = configured.filter((t) => t.model === target.model);
    const providers = [...new Set(using.map((t) => `"${safe(t.provider ?? '')}"`))];
    missing.push(
      `Anthropic does not know the model "${safe(target.model)}" set on provider${providers.length === 1 ? '' : 's'} ${providers.join(', ')}; ` +
      `${using.map((t) => t.operation).join(', ')} will fail until it is corrected (nothing is sent to another model in its place).`,
    );
  }
  const uncheckedNote = unchecked.length > 0 ? ` Not verified: ${unchecked.join(', ')}.` : '';

  const formsNote = describeRequestForms(await (options.requestForms ?? daemonRequestForms)(), targets);
  const detail = `${base.detail} ${describeTargets(targets)}${formsNote}${uncheckedNote}${missing.length > 0 ? ` ${missing.join(' ')}` : ''}`;
  const status = missing.length > 0 && base.status === 'pass' ? 'warn' : base.status;
  return result(LLM_PROVIDERS_CHECK_ID, status, detail, false);
}

/**
 * How the daemon is calling each Anthropic model in use, since the form
 * changes latency and output tokens severalfold. A model is only listed once
 * the API has made the daemon change a setting for it.
 */
function describeRequestForms(forms: Record<string, string>, targets: OperationTarget[]): string {
  const models = [...new Set(targets.filter((t) => t.kind === 'anthropic').map((t) => t.model))];
  const known = models.filter((m) => typeof forms[m] === 'string');
  if (known.length === 0) return '';
  return ` Request form: ${known.map((m) => `${safe(m)}: ${safe(forms[m])}`).join('; ')}.`;
}

/** Ask a running daemon; an unreachable or older daemon yields nothing. */
async function daemonRequestForms(): Promise<Record<string, string>> {
  try {
    const { probeDaemon, connectDaemon } = await import('../daemon-client.js');
    if (!(await probeDaemon(500))) return {};
    const client = await connectDaemon();
    try {
      const status = (await client.call('status', {}, 5000)) as { llm_request_forms?: unknown } | null;
      const forms = status?.llm_request_forms;
      if (typeof forms !== 'object' || forms === null) return {};
      const out: Record<string, string> = {};
      for (const [model, form] of Object.entries(forms as Record<string, unknown>)) {
        if (typeof form === 'string') out[model] = form;
      }
      return out;
    } finally {
      client.close();
    }
  } catch {
    return {};
  }
}

/** Model ids and provider names come from local config, but they reach a terminal. */
function safe(text: string): string {
  return sanitizeForLog(text).slice(0, 80);
}

/** `Models: long-term, supersession → sonnet (claude-sonnet-5-5); … → claude (claude-haiku-4-5, built-in).` */
export function describeTargets(targets: OperationTarget[]): string {
  const groups = new Map<string, ModelledOperation[]>();
  for (const t of targets) {
    const where = t.provider === null
      ? 'no provider selected'
      : `${safe(t.provider)} (${t.model.length > 0 ? safe(t.model) : 'no model set'}${t.modelSource === 'built-in' ? ', built-in' : ''})`;
    groups.set(where, [...(groups.get(where) ?? []), t.operation]);
  }
  return `Models: ${[...groups.entries()].map(([where, ops]) => `${ops.join(', ')} → ${where}`).join('; ')}.`;
}

function configuredTargets(): OperationTarget[] {
  try {
    const llm = effectiveLlmConfig(getConfig().cortex?.llm);
    if (resolveRegistry(llm).size === 0) return [];
    return (Object.keys(OPERATION_DEFAULT_MODELS) as ModelledOperation[]).map((op) => describeOperationTarget(op, llm));
  } catch {
    return [];
  }
}

/**
 * Ask Anthropic's Models API whether a model id exists. One GET, no tokens
 * spent. Needs think's API key; a machine that reaches Anthropic some other
 * way (no key set) is reported as unchecked, not as a problem, and so is any
 * answer other than "found" or "not found".
 */
export async function checkAnthropicModel(model: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ModelCheck> {
  let apiKey: string;
  try {
    apiKey = resolveThinkApiKey();
  } catch {
    // It throws when neither key variable is set; it never returns empty.
    return { status: 'unchecked', reason: 'no Anthropic API key on this machine' };
  }
  try {
    const response = await undiciFetch(`https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, {
      method: 'GET',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 200) return { status: 'found' };
    if (response.status === 404) return { status: 'missing' };
    return { status: 'unchecked', reason: `Anthropic answered HTTP ${response.status}` };
  } catch (err) {
    return { status: 'unchecked', reason: err instanceof Error ? sanitizeForLog(err.message).slice(0, 80) : 'request failed' };
  }
}

async function checkReachability(
  options: LlmProvidersOptions = {},
): Promise<CheckResult> {
  const providers = options.providers ?? configuredProviders();
  const hasFallback = options.hasFallback ?? configuredFallback();
  const probe = options.probe ?? probeProviderEndpoint;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  if (providers.length === 0) {
    return result(
      LLM_PROVIDERS_CHECK_ID,
      'pass',
      'No LLM provider configured.',
    );
  }

  // Sequential rather than concurrent: a handful of providers at 3s each is
  // bounded and small, and one probe cannot starve another's event-loop turn.
  const probes: ProviderProbe[] = [];
  for (const provider of providers) {
    probes.push(await probe(provider, timeoutMs));
  }

  const unreachable = probes.filter((p) => p.status === 'unreachable');
  if (unreachable.length === 0) {
    const skipped = probes.filter((p) => p.status === 'skipped');
    const skipNote = skipped.length > 0
      ? ` (${skipped.map((p) => `${p.name}: ${p.detail}`).join(', ')})`
      : '';
    return result(
      LLM_PROVIDERS_CHECK_ID,
      'pass',
      `${plural(probes.length - skipped.length, 'provider')} reachable${skipNote}.`,
    );
  }

  const detail = unreachable.map((p) => `${p.name} (${p.detail})`).join('; ');
  // Never fixable: doctor cannot start someone's model server, and it must not
  // rewrite their provider config to route around one.
  if (hasFallback) {
    return result(
      LLM_PROVIDERS_CHECK_ID,
      'warn',
      `${plural(unreachable.length, 'provider')} unreachable: ${detail}. ` +
        'A fallback is configured, so work routes there instead.',
      false,
    );
  }
  return result(
    LLM_PROVIDERS_CHECK_ID,
    'fail',
    `${plural(unreachable.length, 'provider')} unreachable: ${detail}. ` +
      'No `cortex.llm.fallback` is configured, so LLM-backed work has nowhere to go.',
    false,
  );
}

// ---------------------------------------------------------------------------
// Production defaults
// ---------------------------------------------------------------------------

/**
 * Every provider this machine would actually send to: the `cortex.llm`
 * registry when one is configured, else the legacy `cortex.local` endpoint
 * bridged onto the same shape (the router treats them the same way, so the
 * check has to as well, or a legacy config would report "no LLM provider
 * configured" while happily routing curation to a dead server).
 */
function configuredProviders(): ResolvedProvider[] {
  let cortex;
  try {
    cortex = getConfig().cortex;
  } catch {
    return [];
  }

  const registry = [...resolveRegistry(cortex?.llm).values()];
  if (registry.length > 0) return registry;

  const legacy = resolveLocalConfig(cortex?.local);
  if (legacy.endpoint.length === 0) return [];
  return [{
    name: 'local',
    kind: 'openai',
    endpoint: legacy.endpoint,
    model: legacy.model,
    apiKey: legacy.apiKey,
    offMachine: false,
    ctxBudget: legacy.ctxBudget,
    timeoutMs: legacy.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    disableThinking: legacy.disableThinking ?? false,
  }];
}

/** True when `cortex.llm.fallback` names a provider (not `'skip'`). */
function configuredFallback(): boolean {
  try {
    const fallback = effectiveLlmConfig(getConfig().cortex?.llm)?.fallback?.trim();
    return fallback !== undefined && fallback.length > 0 && fallback !== 'skip';
  } catch {
    return false;
  }
}

/**
 * The real probe: GET `<endpoint>/models`, no auth header, no body.
 *
 * Uses undici's `fetch` for the same reason `OpenAiCompatibleLlmClient` does —
 * Node's global fetch carries its own timeout policy this module should not
 * inherit — and an `AbortSignal.timeout`, which can only LOWER a deadline, so
 * `timeoutMs` is the real ceiling here.
 *
 * Any HTTP status counts as reachable. A 401/403/404 means a server answered,
 * which is what this check asks; whether the key is right is the transport's
 * problem, not doctor's, and probing it would mean sending a credential to
 * report on a machine's health.
 */
export async function probeProviderEndpoint(
  provider: ResolvedProvider,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<ProviderProbe> {
  if (provider.kind !== 'openai') {
    return {
      name: provider.name,
      status: 'skipped',
      detail: `${provider.kind} transport — no liveness endpoint to probe`,
    };
  }
  if (provider.endpoint.length === 0) {
    return {
      name: provider.name,
      status: 'unreachable',
      detail: 'no endpoint configured',
    };
  }

  const url = `${provider.endpoint.replace(/\/+$/, '')}/models`;
  try {
    const response = await undiciFetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      name: provider.name,
      status: 'reachable',
      detail: `HTTP ${response.status} from ${url}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name: provider.name,
      status: 'unreachable',
      detail: `${provider.endpoint}: ${message}`,
    };
  }
}
