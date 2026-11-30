/**
 * The recall variant for a managed block on THIS machine, now
 * (think-cli#126): `recall.mode` from config if set, else what
 * `inspectClaudeIntegration` finds registered.
 *
 * `projectDir` is the directory the block's file lives in. A hook or MCP
 * server registered for that project only (`think hook install --project`,
 * `think mcp install --project`) counts for a block there and for no other,
 * so two repos on one machine can carry different paragraphs. An explicit
 * `recall.mode` is machine-wide and wins everywhere.
 *
 * Kept apart from `lib/recall-mode.ts` so that module stays free of the
 * doctor check it is consumed by.
 */

import { inspectClaudeIntegration } from './doctor/claude-integration.js';
import { configuredRecallMode, resolveRecall, type ResolvedRecall } from './recall-mode.js';

export function currentRecall(projectDir: string): ResolvedRecall {
  return resolveRecall(configuredRecallMode(), inspectClaudeIntegration({ projectDir }));
}
