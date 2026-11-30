/**
 * How agents on this machine are told to recall (think-cli#126).
 *
 * The work-log managed block opens with one paragraph about recall. It used
 * to assume both integrations: "context is auto-injected by the hook; call
 * the `think_recall` MCP tool". On a machine that runs neither, that is wrong
 * three ways, and the one path that works there (`think recall` in a shell)
 * is the one the paragraph waved off. The paragraph now comes in four
 * variants, chosen by:
 *
 *   1. `recall.mode` in config, when set: `hook`, `mcp` or `cli`. An explicit
 *      mode wins over what is installed, so a team can pick CLI recall on
 *      purpose and keep it across `think update`.
 *   2. Otherwise (auto), what is registered: both → `both`, one → that one,
 *      neither → `cli`.
 *
 * There is no explicit `both`. Both integrations registered with no mode set
 * already resolves to it, which is every machine that has both today; an
 * explicit value would only matter for a machine that wants the hook+MCP
 * paragraph while missing one of them, which is the wrong paragraph.
 *
 * This module is pure (config read aside). Reading the registrations is
 * `lib/recall-resolve.ts`.
 */

import { getConfig, saveConfig } from './config.js';
import type { ClaudeIntegrationState } from './doctor/claude-integration.js';

/** The explicit modes `recall.mode` and `think init --recall` accept. */
export const RECALL_MODES = ['hook', 'mcp', 'cli'] as const;
export type RecallMode = (typeof RECALL_MODES)[number];

/** Which recall paragraph a block carries. */
export type RecallVariant = 'both' | RecallMode;

const PARAGRAPHS: Readonly<Record<RecallVariant, string>> = {
  // Unchanged from the single paragraph every block carried before
  // think-cli#126, so a machine with both integrations sees no rewrite.
  both:
    'Context is auto-injected via the UserPromptSubmit hook on every turn (additionalContext field); call the `think_recall` MCP tool mid-conversation when you need to drill into a specific topic. You don\'t need to manually run `think recall` unless you want to inspect what\'s stored.',
  hook:
    'Context is auto-injected via the UserPromptSubmit hook on every turn (additionalContext field). To drill into a specific topic mid-conversation, run `think recall "<topic>"` in a shell.',
  mcp:
    'Nothing is injected automatically. Call the `think_recall` MCP tool before answering a question about a person, a ticket, a prior decision, or whether something shipped, and before starting non-trivial work. You don\'t need to manually run `think recall` unless you want to inspect what\'s stored.',
  cli:
    'Nothing is injected automatically. Run `think recall "<topic>"` in a shell before answering a question about a person, a ticket, a prior decision, or whether something shipped, and before starting non-trivial work.',
};

/** The recall paragraph for a variant: one line, no trailing newline. */
export function recallParagraph(variant: RecallVariant): string {
  return PARAGRAPHS[variant];
}

/** Which variant's paragraph `text` contains, or null when it has none of them. */
export function identifyRecallVariant(text: string): RecallVariant | null {
  for (const variant of Object.keys(PARAGRAPHS) as RecallVariant[]) {
    if (text.includes(PARAGRAPHS[variant])) return variant;
  }
  return null;
}

/** How a variant is named to a person. */
export function describeRecallVariant(variant: RecallVariant): string {
  switch (variant) {
    case 'both':
      return 'hook and MCP tool';
    case 'hook':
      return 'hook';
    case 'mcp':
      return 'MCP tool';
    case 'cli':
      return '`think recall` in a shell';
  }
}

/** A refresh that changed the recall paragraph of one or more work-log blocks. */
export interface RecallParagraphChange {
  /** The paragraph the blocks carried before; the first one seen when they differed. */
  from: RecallVariant;
  to: RecallVariant;
  /** The explicit `recall.mode`, or null when `to` was derived from what is registered. */
  mode: RecallMode | null;
  /** Why `to`, in a few words. */
  reason: string;
  paths: string[];
}

/** One line for `think update`: what the recall paragraph changed to, and why. */
export function describeRecallChange(change: RecallParagraphChange): string {
  const n = change.paths.length;
  const next = change.mode === null
    ? 'To pin a mode, run `think init --recall hook|mcp|cli`.'
    : 'Change it with `think init --recall`.';
  return (
    `Recall guidance in ${n} managed block${n === 1 ? '' : 's'} changed from ${describeRecallVariant(change.from)} ` +
    `to ${describeRecallVariant(change.to)}, because ${change.reason}. ${next}`
  );
}

export class RecallModeError extends Error {}

/** Parse a `--recall` value. `auto` means "no explicit mode" and returns null. */
export function parseRecallMode(raw: string): RecallMode | null {
  const value = raw.trim().toLowerCase();
  if (value === 'auto') return null;
  if ((RECALL_MODES as readonly string[]).includes(value)) return value as RecallMode;
  throw new RecallModeError(
    `unknown recall mode: ${raw.trim().slice(0, 32)} (valid modes: ${RECALL_MODES.join(', ')}, or auto)`,
  );
}

/**
 * `recall.mode` from config, or null for auto. A missing config, a missing
 * key and an unrecognised value all read as auto: the paragraph then follows
 * what is installed, which is the behaviour with no setting at all.
 */
export function configuredRecallMode(): RecallMode | null {
  let raw: unknown;
  try {
    raw = getConfig().recall?.mode;
  } catch {
    return null;
  }
  return typeof raw === 'string' && (RECALL_MODES as readonly string[]).includes(raw) ? (raw as RecallMode) : null;
}

/** Store an explicit mode, or clear it (null = auto). */
export function saveRecallMode(mode: RecallMode | null): void {
  const config = getConfig();
  const recall = { ...(config.recall ?? {}) };
  if (mode === null) delete recall.mode;
  else recall.mode = mode;
  if (Object.keys(recall).length === 0) delete config.recall;
  else config.recall = recall;
  saveConfig(config);
}

export interface ResolvedRecall {
  variant: RecallVariant;
  /** The explicit mode, or null when the variant was derived from what is installed. */
  mode: RecallMode | null;
  /** Why this variant, in a few words, for `think update` and `think init`. */
  reason: string;
}

/** Pick the variant: the explicit mode if there is one, else what is registered. */
export function resolveRecall(mode: RecallMode | null, state: ClaudeIntegrationState): ResolvedRecall {
  if (mode !== null) {
    return { variant: mode, mode, reason: `recall.mode is ${mode}` };
  }
  const hook = state.hook.registered;
  const mcp = state.mcp.registered;
  if (hook && mcp) {
    return { variant: 'both', mode, reason: 'the think hook and MCP server are both registered' };
  }
  if (hook) return { variant: 'hook', mode, reason: 'the think hook is registered and the MCP server is not' };
  if (mcp) return { variant: 'mcp', mode, reason: 'the think MCP server is registered and the hook is not' };
  return { variant: 'cli', mode, reason: 'neither the think hook nor the MCP server is registered' };
}
