/**
 * The recall variant for THIS machine, now (think-cli#126): `recall.mode`
 * from config if set, else what `inspectClaudeIntegration` finds registered.
 *
 * Kept apart from `lib/recall-mode.ts` so that module stays free of the
 * doctor check it is consumed by.
 */

import { inspectClaudeIntegration } from './doctor/claude-integration.js';
import { configuredRecallMode, resolveRecall, type ResolvedRecall } from './recall-mode.js';

export function currentRecall(): ResolvedRecall {
  return resolveRecall(configuredRecallMode(), inspectClaudeIntegration());
}
