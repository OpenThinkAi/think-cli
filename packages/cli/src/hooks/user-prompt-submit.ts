/**
 * Claude Code `UserPromptSubmit` hook — AGT-312, rewritten for think 4.0 in
 * AGT-2847 (D-16, D-17, D-20, D-22, D-42).
 *
 * Entrypoint invoked by Claude Code on every user prompt. It finds memories
 * and emits them via `hookSpecificOutput.additionalContext`, so Claude Code
 * injects them into the agent's context before it processes the prompt. How it
 * finds them is the `hook.mode` setting, read on every prompt.
 *
 * "tags" (the default) runs `think about` with the searches the agent has run
 * in this session:
 *
 *   1. ask the daemon for the session's searches (`session_searches`): the
 *      exact search text of each `think recall` the agent ran, which the
 *      daemon holds in memory per session;
 *   2. ask the daemon's `about` method for the memories tagged under searches
 *      similar to those;
 *   3. inject what `think about` would print for them.
 *
 * In this mode the hook never searches: it does not call recall, and the
 * user's message is not a search text (D-16, D-17). Only two things about the
 * message are used: its length, to decide whether it is substantial enough for
 * the no-recall line (D-21), and how it starts, to leave automated messages
 * alone.
 *
 * "prompt" runs recall with the user's message:
 *
 *   1. call the daemon's `recall` with the message, cut to
 *      HOOK_PROMPT_MAX_CHARS, as the search text;
 *   2. keep the results that score at least `hook.minScore`, best first, at
 *      most HOOK_ABOUT_LIMIT;
 *   3. inject them in the same form, under a first line of their own.
 *
 * A message shorter than NOTICE_MIN_PROMPT_LENGTH characters, trimmed, is not
 * searched with and nothing is injected. Tags are not looked up, though recall
 * itself uses them when `recall.tagBoost` or `recall.tagRescue` is set. The
 * call carries the session id as `seen_session_id`, not `session_id`, so the
 * message is not noted as one of the agent's searches.
 *
 * What it never does, in either mode:
 *   - write. It writes no tag and no memory (D-16); the one thing it notes is
 *     which memories it injected, in the daemon's memory (D-18);
 *   - show a memory id. The injected text carries none, so an injected memory
 *     cannot be passed to `think tag`; tags come only from a recall an agent
 *     ran (D-20).
 *
 * Never twice (AGT-2848, D-18): the hook does not inject a memory the session
 * has already seen, whether one of its recalls returned it or the hook
 * injected it earlier. The `about` or `recall` call carries the session id, so
 * the daemon leaves those out, and after a memory is injected the hook notes it
 * with the daemon's `session_seen` method. The seen-list lives in the daemon's
 * memory beside the session's searches (D-19). When nothing new is found the
 * hook prints the empty result.
 *
 * Compaction (AGT-2849, D-18): the seen-list resets when the session's context
 * is compacted, since the agent has then lost what it had. `think hook
 * install` registers this same script for Claude Code's `SessionStart` event
 * with the `compact` matcher, which Claude Code raises once a compaction has
 * finished. On that event the hook calls the daemon's `session_compacted`
 * method and prints the empty result; it injects nothing then. The session's
 * searches are kept, so the next prompt can inject again what was seen before.
 *
 * In "tags" mode, with no searches in the session there is nothing to look up.
 * That is every session's first message, until the agent's first recall
 * (D-42), and every message after a daemon restart, which forgets the searches.
 * On such a message, if it is substantial (at least NOTICE_MIN_PROMPT_LENGTH characters,
 * trimmed), the hook injects one line saying no recall has run yet, at most
 * once per session (D-21, AGT-2850); the daemon remembers, in memory only,
 * which sessions have been told (`no_recall_notice`). Otherwise nothing is
 * injected. In "prompt" mode the same line, under the same rule, is injected
 * when no memory scores high enough. The hook is optional: recall and tag work
 * without it (D-22).
 *
 * Protocol ref: Claude Code hook protocol (UserPromptSubmit shape).
 *
 * Input (stdin, JSON), as Claude Code sends it:
 *   { hook_event_name: "UserPromptSubmit"; prompt: string; session_id: string;
 *     transcript_path: string; cwd: string }
 *
 * `session_id` is read. So is `prompt`: in "tags" mode only for its trimmed
 * length and whether it starts like an automated message, in "prompt" mode as
 * the search text too.
 *
 * Or, after a compaction (registered with the `compact` matcher):
 *   { hook_event_name: "SessionStart"; source: "compact"; session_id: string;
 *     transcript_path: string; cwd: string }
 *
 * Output (stdout, JSON):
 *   { hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string } }
 *   — or an empty object when there is nothing to inject.
 *
 * Fail-open contract: any error (stdin parse, daemon connect, any daemon
 * call, a daemon too old to know these methods) causes exit 0 with no
 * additionalContext. The hook MUST NOT block the user's prompt.
 *
 * Security note: `additionalContext` is injected into the agent's context
 * window. Each memory's text is wrapped in the same `<recall-result>` element
 * `think recall` uses to mark memory text as untrusted, truncated to
 * ABOUT_CONTENT_MAX_CHARS, and memories whose trust tier is `quarantined` are
 * left out by the daemon — see `lib/about-format.ts` and
 * `daemon/about-handler.ts`.
 *
 * Performance target: <500ms warm (daemon already running). The daemon
 * calls share one HOOK_TIMEOUT_MS budget so that even accounting for stdin
 * read and serialization the total hook latency stays below the warm target.
 * When the daemon is not running the hook does not start it: it connects with
 * `spawn: false`, gets a DaemonUnavailableError on the first refused connect,
 * and returns empty output at once instead of waiting out the daemon's spawn
 * window (up to 90s before AGT-2842). The next CLI command that needs the
 * daemon starts it.
 *
 * The daemon embeds a search text the first time it is asked about and keeps
 * the vector in memory. The first message after a burst of new recalls, or
 * after the embedding model was unloaded, can therefore run past the budget
 * and inject nothing; the daemon finishes the work, and the next message is
 * answered from the kept vectors. In "prompt" mode every message is a new text
 * to embed, so a message sent while the model is not loaded gets nothing.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectDaemon } from '../lib/daemon-client.js';
import { formatAboutResponse, formatMessageMatches } from '../lib/about-format.js';
import { DEFAULT_HOOK_MIN_SCORE, getConfig, type HookMode } from '../lib/config.js';
import type { AboutResult } from '../daemon/about-handler.js';
import type { RecallEntry } from '../daemon/recall.js';
import type { SessionSearchesResult } from '../daemon/session-searches.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Most memories injected on one prompt. */
export const HOOK_ABOUT_LIMIT = 5;

/**
 * Most search texts asked about on one prompt: the session's most recent
 * distinct ones. They say what the session is working on now. Asking about
 * more keeps bringing memories for subjects the session has left: in a blind
 * grading of 58 real injections, three searches kept all 8 memories that were
 * used and dropped half of the 101 that were off topic at twenty.
 */
export const HOOK_MAX_SEARCHES = 3;

/** Most characters of the message used as the search text in "prompt" mode. */
export const HOOK_PROMPT_MAX_CHARS = 2_000;

/** How many results "prompt" mode asks recall for, before `hook.minScore` is applied. */
export const HOOK_RECALL_LIMIT = 15;

/**
 * How a message starts when Claude Code or another agent sent it, not the
 * user: a background task finishing, or a subagent's report. The agent is
 * picking up work already under way, so nothing is injected; the next message
 * from the user gets whatever is new.
 */
const AUTOMATED_MESSAGE_STARTS = [
  '<task-notification>',
  '<agent-message',
  'Another Claude session sent a message:',
  '[SYSTEM NOTIFICATION',
];

/** Whether a message was sent by the harness or another agent, judged by how it starts. */
export function isAutomatedMessage(prompt: string): boolean {
  const text = prompt.trimStart();
  return AUTOMATED_MESSAGE_STARTS.some((start) => text.startsWith(start));
}

/**
 * Time budget in milliseconds for the daemon calls together.
 *
 * 400ms keeps warm hook latency well under the 500ms target even after
 * accounting for stdin read and JSON serialization overhead. A slow or
 * overloaded daemon is not waited for (fail open) rather than delaying the
 * user's prompt.
 */
export const HOOK_TIMEOUT_MS = 400;

/**
 * Shortest message, in trimmed characters, that counts as substantial for the
 * no-recall line (D-21). Follow-ups like "ok", "yes go ahead" or "continue"
 * are not told; a real request is.
 */
export const NOTICE_MIN_PROMPT_LENGTH = 20;

/** The one line injected when no recall has run in the session (D-21). */
export const NO_RECALL_LINE =
  'think: no `think recall` has run in this session yet. Run one about this work before anything significant.';

/**
 * Least time given to noting the injected memories (`session_seen`) when the
 * lookups used up the budget. The call is an in-memory write in the
 * daemon, so this is ample, and it keeps a slow lookup from leaving the
 * memories unnoted and so injected again on the next message.
 */
export const HOOK_SEEN_MIN_TIMEOUT_MS = 50;

// ---------------------------------------------------------------------------
// Stdin reader
// ---------------------------------------------------------------------------

/** Read all of stdin and return as a string. Accepts an optional stream for testing. */
export async function readStdin(stream?: NodeJS.ReadableStream): Promise<string> {
  const src = stream ?? process.stdin;
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    src.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)));
    src.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    src.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

/** Emit the hook response with additionalContext to an output stream. */
export function writeWithContext(additionalContext: string, out?: NodeJS.WritableStream): void {
  const output = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext,
    },
  };
  (out ?? process.stdout).write(JSON.stringify(output) + '\n');
}

/** Emit an empty hook response (nothing to inject). */
export function writeEmpty(out?: NodeJS.WritableStream): void {
  (out ?? process.stdout).write(JSON.stringify({}) + '\n');
}

// ---------------------------------------------------------------------------
// The session's searches
// ---------------------------------------------------------------------------

/**
 * The search texts to ask about, from a `session_searches` result: distinct,
 * most recent first, at most HOOK_MAX_SEARCHES. A search text that is blank
 * is left out. Anything that is not the expected shape yields an empty list.
 */
export function searchTextsToAskAbout(result: unknown): string[] {
  const searches = (result as Partial<SessionSearchesResult> | null)?.searches;
  if (!Array.isArray(searches)) return [];
  const texts = new Set<string>();
  // The daemon returns them oldest first.
  for (let i = searches.length - 1; i >= 0 && texts.size < HOOK_MAX_SEARCHES; i--) {
    const text: unknown = searches[i]?.query;
    if (typeof text === 'string' && text.trim().length > 0) texts.add(text);
  }
  return [...texts];
}

// ---------------------------------------------------------------------------
// "prompt" mode
// ---------------------------------------------------------------------------

/**
 * The hook's settings. An unrecognised mode, or a config that cannot be read,
 * reads as "tags"; a minimum score that is not a number reads as the default.
 */
function hookSettings(): { mode: HookMode; minScore: number } {
  try {
    const hook = getConfig().hook;
    const minScore = hook?.minScore;
    return {
      mode: hook?.mode === 'prompt' ? 'prompt' : 'tags',
      minScore: typeof minScore === 'number' && Number.isFinite(minScore) ? minScore : DEFAULT_HOOK_MIN_SCORE,
    };
  } catch {
    return { mode: 'tags', minScore: DEFAULT_HOOK_MIN_SCORE };
  }
}

/**
 * The recall results to inject: those scoring at least `minScore`, in the
 * order returned, at most HOOK_ABOUT_LIMIT. A memory held by two cortexes is
 * taken once. Throws when the answer is not a list, so the hook fails open.
 */
function matchesToInject(entries: unknown, minScore: number): RecallEntry[] {
  if (!Array.isArray(entries)) throw new Error('recall did not answer with a list');
  const kept = new Map<string, RecallEntry>();
  for (const entry of entries as RecallEntry[]) {
    if (entry.score >= minScore && !kept.has(entry.id)) kept.set(entry.id, entry);
  }
  return [...kept.values()].slice(0, HOOK_ABOUT_LIMIT);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Hook entrypoint. Accepts optional I/O streams for unit-testing without
 * spawning a subprocess. Production callers omit both arguments (fall back to
 * `process.stdin` / `process.stdout`).
 */
export async function main(
  stdin?: NodeJS.ReadableStream,
  stdout?: NodeJS.WritableStream,
): Promise<void> {
  // ── 1. Read + parse stdin ─────────────────────────────────────────────────
  // The message is a search text in "prompt" mode only (D-17).
  let sessionId: string;
  let message = '';
  let substantial = false;
  let compacted = false;
  try {
    const raw = await readStdin(stdin);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const id = parsed['session_id'];
    if (typeof id !== 'string' || id.length === 0) {
      // No session, so no searches to look up.
      writeEmpty(stdout);
      return;
    }
    sessionId = id;
    if (parsed['hook_event_name'] === 'SessionStart') {
      // Only a compaction resets the seen-list (AGT-2849); any other start
      // (a stray registration) is answered with nothing.
      if (parsed['source'] !== 'compact') {
        writeEmpty(stdout);
        return;
      }
      compacted = true;
    }
    const prompt = parsed['prompt'];
    if (!compacted && typeof prompt === 'string' && isAutomatedMessage(prompt)) {
      writeEmpty(stdout);
      return;
    }
    message = typeof prompt === 'string' ? prompt.trim() : '';
    substantial = message.length >= NOTICE_MIN_PROMPT_LENGTH;
  } catch {
    // Malformed stdin — fail open, don't block the prompt.
    writeEmpty(stdout);
    return;
  }

  // ── 2. Connect to daemon ──────────────────────────────────────────────────
  let client: Awaited<ReturnType<typeof connectDaemon>>;
  try {
    // Never start the daemon from the hook: a cold start can take far longer
    // than a prompt should wait (AGT-2842).
    client = await connectDaemon({ spawn: false });
  } catch {
    // Daemon not running or unexpected connect error — fail open silently.
    writeEmpty(stdout);
    return;
  }

  // ── 3a. After a compaction: reset the seen-list, inject nothing ─────────
  if (compacted) {
    try {
      await client.call('session_compacted', { session_id: sessionId }, HOOK_TIMEOUT_MS);
    } catch {
      // An older daemon or a timeout — fail open; memories stay seen.
    } finally {
      try { client.close(); } catch { /* best-effort */ }
    }
    writeEmpty(stdout);
    return;
  }

  // ── 3. Find the memories to inject ───────────────────────────────────────
  const deadline = Date.now() + HOOK_TIMEOUT_MS;
  const timeLeft = (): number => Math.max(1, deadline - Date.now());
  const { mode, minScore } = hookSettings();
  let additionalContext = '';
  try {
    let memories: { id: string }[] = [];
    if (mode === 'prompt' && substantial) {
      // `seen_session_id` leaves out what the session has seen (D-18) without
      // noting the message as one of the agent's searches (D-17).
      const entries = await client.call(
        'recall',
        {
          query: [...message].slice(0, HOOK_PROMPT_MAX_CHARS).join(''),
          limit: HOOK_RECALL_LIMIT,
          seen_session_id: sessionId,
        },
        timeLeft(),
      );
      const matches = matchesToInject(entries, minScore);
      memories = matches;
      additionalContext = formatMessageMatches(matches);
    }

    // "tags" mode looks the session's searches up. "prompt" mode, with nothing
    // to inject, needs them only to know whether the no-recall line is due.
    if (mode === 'tags' || (substantial && additionalContext.length === 0)) {
      const searchTexts = searchTextsToAskAbout(
        await client.call('session_searches', { session_id: sessionId }, mode === 'tags' ? HOOK_TIMEOUT_MS : timeLeft()),
      );
      if (searchTexts.length === 0) {
        // No recall has run in this session: nothing to look up (D-42). On a
        // substantial message, say so once per session (D-21).
        if (substantial) {
          const notice = (await client.call(
            'no_recall_notice',
            { session_id: sessionId },
            timeLeft(),
          )) as { say?: unknown } | null;
          if (notice?.say === true) {
            writeWithContext(NO_RECALL_LINE, stdout);
            return;
          }
        }
        writeEmpty(stdout);
        return;
      }
      if (mode === 'tags') {
        // `session_id` leaves out what the session has already seen (D-18).
        const about = (await client.call(
          'about',
          { queries: searchTexts, limit: HOOK_ABOUT_LIMIT, session_id: sessionId },
          timeLeft(),
        )) as AboutResult;

        // The same text `think about` prints (D-15), which carries no ids (D-20).
        // A result that is not the expected shape throws: fail open below.
        const tagged = Array.isArray(about?.memories) ? about.memories.slice(0, HOOK_ABOUT_LIMIT) : [];
        memories = tagged;
        additionalContext = formatAboutResponse(searchTexts, tagged);
      }
    }

    // Note what is about to be injected, so it is not injected again (D-18).
    // Failing to note it does not withhold it: at worst it repeats once.
    if (additionalContext.length > 0) {
      try {
        await client.call(
          'session_seen',
          { session_id: sessionId, ids: memories.map((m) => m.id) },
          Math.max(HOOK_SEEN_MIN_TIMEOUT_MS, deadline - Date.now()),
        );
      } catch { /* inject anyway */ }
    }
  } catch {
    // A call failed (timeout, daemon error, older daemon) or answered with an
    // unexpected shape — fail open.
    writeEmpty(stdout);
    return;
  } finally {
    try { client.close(); } catch { /* best-effort */ }
  }

  // ── 4. Emit output ────────────────────────────────────────────────────────
  // Nothing new to inject prints the empty result (D-18).
  if (additionalContext.length === 0) {
    writeEmpty(stdout);
    return;
  }

  writeWithContext(additionalContext, stdout);
}

// ---------------------------------------------------------------------------
// Script entrypoint — guarded so main() only runs when invoked directly by
// Claude Code (or the shell), not on every module import (e.g. during tests).
//
// ESM has no `require.main === module` equivalent. The canonical guard is
// comparing import.meta.url against the resolved path of process.argv[1] —
// but `fs.realpathSync` is required on BOTH sides because macOS resolves
// symlinks (e.g. `/tmp` → `/private/tmp`) in `import.meta.url` while leaving
// `process.argv[1]` unresolved. A direct string compare silently fails for
// the same physical file when either path traverses a symlink, which makes
// the hook a no-op (and Claude Code surfaces the empty/failed response as
// "UserPromptSubmit hook error … :2"). Same idiom as `daemon/index.ts`
// auto-execute block (fix shipped in alpha.7).
// ---------------------------------------------------------------------------
let _invokedAsScript = false;
if (process.argv[1]) {
  try {
    _invokedAsScript = fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // If realpath fails (path missing, perms), assume not script-invoked.
  }
}
if (_invokedAsScript) {
  main().catch(() => {
    // Catch-all: any unhandled rejection — fail open, don't crash Claude Code.
    writeEmpty();
  });
}
