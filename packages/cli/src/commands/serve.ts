import path from 'node:path';
import { Command } from 'commander';
import { GITHUB_EVENT_KINDS } from '../lib/subscription-settings.js';

/**
 * `think serve` boots the proxy that curates external events into memories.
 *
 * The serve module (hono / @hono/node-server / zod / scheduler / vault)
 * is **lazy-imported** from inside the action handler so users who never
 * run `serve` don't pay the cold-start cost on hot paths like `think sync`
 * and `think recall`. Bundle size still grows by the proxy's deps; only
 * startup latency for non-serve commands is protected.
 *
 * @hono/node-server is on 2.x (security advisory GHSA range <2.0.5; no
 * patched 1.x exists). The `serve({ fetch, port })` surface this module and
 * boot-entry.ts use is unchanged between 1.x and 2.x — the majors are a
 * Node >=20 floor and internals — and the serve/boot smoke tests run
 * against 2.x. A workspace override also forces 2.x under
 * @modelcontextprotocol/sdk (its own pin is a vulnerable ^1.19.9); think
 * only uses the MCP stdio transport, which never touches node-server.
 *
 * All knobs are env-driven (`THINK_TOKEN`, `THINK_VAULT_KEY`, `PORT`,
 * `THINK_DB_PATH`, `THINK_POLL_INTERVAL_SECONDS`, `NODE_ENV`) — that's
 * load-bearing for Railway / docker-compose deployments where flags don't
 * survive container restarts. Defaults: PORT=4823, poll=600s.
 *
 * One exception: `--peer-id <value>` (AGT-385) is a flag rather than an
 * env var because (a) the value is persisted to sqlite on first
 * presentation, so subsequent restarts without the flag still pick it up,
 * and (b) operators only set it once for a "fixed name" deployment — a
 * persistent env-var in compose config would conflict with the persisted
 * value on every restart.
 */
export const serveCommand = new Command('serve')
  .description('Boot the open-think proxy server (env-driven; see `docs/serve.md`)')
  .option(
    '--peer-id <value>',
    'Override the persisted proxy peer-id (one-time setter; the value is persisted to sqlite). For ' +
      'fixed-name deployments such as `proxy-anglepoint`. Leave unset to reuse the persisted value or ' +
      'auto-generate on first boot.',
  )
  .action(async (opts: { peerId?: string }) => {
    const { runServe } = await import('../serve/boot-entry.js');
    await runServe({ peerIdOverride: opts.peerId });
  });

/**
 * Resolves the sqlite DB path the running proxy would use. Mirrors
 * `runServe()` in `boot-entry.ts`: `THINK_DB_PATH` if set, otherwise
 * `./open-think.sqlite` relative to the cwd. `:memory:` is treated as
 * a sentinel.
 *
 * Centralised here so every `serve` subcommand reads the same path the
 * server writes to — divergence here means an admin command would
 * silently operate on a different DB than the running proxy.
 */
function resolveDbPath(): string {
  const raw = process.env.THINK_DB_PATH ?? './open-think.sqlite';
  return raw === ':memory:' ? raw : path.resolve(raw);
}

serveCommand
  .command('status')
  .description('Print the persisted proxy state without starting the server')
  .action(async () => {
    // Lazy-import to keep the hot CLI path free of the `node:sqlite` cost
    // for users who never run the proxy.
    const { openDb } = await import('../serve/db.js');
    const { readProxyPeerId } = await import('../serve/peer-id.js');
    const { listSubscriptionsByKind } = await import('../serve/admin.js');

    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      const peerId = readProxyPeerId(db);
      console.log(`db path:        ${DB_PATH}`);
      // `(unset — will auto-generate on first boot)` rather than empty so a
      // sysadmin reading the output doesn't think the field is broken.
      console.log(`proxy peer-id:  ${peerId ?? '(unset — will auto-generate on first boot)'}`);

      // Subscription listing grouped by connector kind (AGT-388 AC #4).
      // Empty state is signalled explicitly — silence after the header
      // would look like a bug to a sysadmin reading the output.
      const grouped = listSubscriptionsByKind(db);
      const kinds = Object.keys(grouped);
      console.log('subscriptions:');
      if (kinds.length === 0) {
        console.log('  (none)');
      } else {
        for (const kind of kinds) {
          console.log(`  ${kind}:`);
          for (const sub of grouped[kind]) {
            const lastPolled = sub.last_polled_at ?? 'never';
            console.log(
              `    - ${sub.pattern}  (id=${sub.id}, created=${sub.created_at}, last_polled=${lastPolled})`,
            );
            // Per-subscription ingest settings (think-cli#119). Printed only
            // when one is set, so a proxy that uses none reads as before.
            const settings = describeSubscriptionSettings(sub);
            if (settings !== null) console.log(`        ${settings}`);
          }
        }
      }
    } finally {
      db.close();
    }
  });

/** Ingest-settings flags shared by `serve subscribe` and `serve set` (think-cli#119). */
interface ServeSettingsFlags {
  eventKinds?: string;
  curation?: string;
  maxWords?: string;
}

const SERVE_KINDS_HELP = `Comma-separated GitHub event kinds to ingest: ${GITHUB_EVENT_KINDS.join(', ')}. GitHub only`;
const SERVE_CURATION_HELP =
  'How events become memories: `full` (several paragraph memories per event) or `brief` (one single-line memory per event)';
const SERVE_MAX_WORDS_HELP = 'Word cap for a brief memory, 5-200 (default 30); used only in brief mode';

/**
 * Turn the flags into a settings input. With `allowDefault`, the literal
 * `default` clears a setting (null). Values are validated by the admin
 * helper that receives them; only the word cap is parsed here, since it has
 * to become a number first.
 */
function serveSettingsFromFlags(
  flags: ServeSettingsFlags,
  allowDefault: boolean,
): { event_kinds?: string[] | null; curation?: string | null; max_words?: number | null } {
  const isDefault = (v: string) => allowDefault && v.trim().toLowerCase() === 'default';
  const out: { event_kinds?: string[] | null; curation?: string | null; max_words?: number | null } = {};
  if (flags.eventKinds !== undefined) {
    out.event_kinds = isDefault(flags.eventKinds) ? null : flags.eventKinds.split(',');
  }
  if (flags.curation !== undefined) out.curation = isDefault(flags.curation) ? null : flags.curation;
  if (flags.maxWords !== undefined) {
    // A non-number becomes NaN, which the admin helper rejects with the valid range.
    out.max_words = isDefault(flags.maxWords) ? null : Number(flags.maxWords);
  }
  return out;
}

/** `kinds=… curation=… max-words=…` for the settings that are set, else null. */
function describeSubscriptionSettings(sub: {
  event_kinds: string[] | null;
  curation: string | null;
  max_words: number | null;
}): string | null {
  const parts: string[] = [];
  if (sub.event_kinds && sub.event_kinds.length > 0) parts.push(`kinds=${sub.event_kinds.join(',')}`);
  if (sub.curation) parts.push(`curation=${sub.curation}`);
  if (typeof sub.max_words === 'number') parts.push(`max-words=${sub.max_words}`);
  return parts.length > 0 ? parts.join(' ') : null;
}

serveCommand
  .command('subscribe')
  .description('Add a connector subscription to the running proxy')
  .argument('<kind>', 'Connector kind, e.g. `github`')
  .argument('<pattern>', 'Source pattern; for github this is `<owner>/<repo>`')
  .option('--event-kinds <kinds>', `${SERVE_KINDS_HELP}. Default: THINK_GITHUB_EVENT_KINDS if set, else every kind`)
  .option('--curation <mode>', `${SERVE_CURATION_HELP}. Default: THINK_GITHUB_CURATION if set (github only), else full`)
  .option('--max-words <n>', SERVE_MAX_WORDS_HELP)
  .action(async (kind: string, pattern: string, flags: ServeSettingsFlags) => {
    const { openDb } = await import('../serve/db.js');
    const { addSubscription } = await import('../serve/admin.js');
    const { buildDefaultRegistry } = await import('../serve/connectors/registry.js');
    const { SubscriptionSettingError } = await import('../lib/subscription-settings.js');

    const settings = serveSettingsFromFlags(flags, false);
    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      let result: ReturnType<typeof addSubscription>;
      try {
        result = addSubscription(db, kind, pattern, { settings });
      } catch (err) {
        if (err instanceof SubscriptionSettingError) {
          console.error(`subscribe: ${err.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      if (result.created) {
        console.log(
          `subscribed: kind=${kind} pattern=${pattern} (id=${result.subscription.id})`,
        );
        const described = describeSubscriptionSettings(result.subscription);
        if (described !== null) console.log(`settings: ${described}`);
      } else {
        console.log(
          `already subscribed: kind=${kind} pattern=${pattern} (id=${result.subscription.id})`,
        );
        if (Object.keys(settings).length > 0) {
          // Re-running `subscribe` never changes a live subscription. Say so
          // and exit non-zero, so a script does not assume the flags applied.
          console.error(
            `subscribe: settings were NOT changed on the existing subscription. To change them, run \`think serve set ${kind} ${pattern}\` with the same options.`,
          );
          process.exitCode = 1;
          return;
        }
      }
      // Warn loudly when the kind has no registered connector. The row
      // gets created either way (so it persists across a future plugin
      // install), but without this hint the scheduler's per-tick warning
      // lands in server logs the operator may never see.
      const registry = buildDefaultRegistry();
      if (!registry.has(kind)) {
        console.warn(
          `warning: kind '${kind}' has no registered connector — subscription created but will not be polled until a matching connector is installed.`,
        );
      }
      // Reminder hints for kinds that actually need a credential. The
      // mock connector ignores credentials so we stay quiet for it. The
      // env-var name follows the `$THINK_<KIND>_PAT` convention enforced
      // by `creds add` (see kind-specific env lookup below).
      if (kind === 'github') {
        console.log(
          `note: add a PAT with \`think serve creds add github ${pattern}\` (reads from stdin or $THINK_GITHUB_PAT).`,
        );
      } else if (kind === 'linear') {
        console.log(
          `note: add a Linear personal API key with \`think serve creds add linear ${pattern}\` (reads from stdin or $THINK_LINEAR_PAT). Generate one at https://linear.app/settings/account/security.`,
        );
      } else if (kind === 'meeting') {
        console.log(
          `note: add a Granola API key with \`think serve creds add meeting ${pattern}\` (reads from stdin or $THINK_MEETING_PAT). Generate one at https://app.granola.ai/settings (Developer / API).`,
        );
      } else if (kind === 'notion') {
        console.log(
          `note: add an integration token with \`think serve creds add notion ${pattern}\` (reads from stdin or $THINK_NOTION_PAT). See docs/serve.md for pattern grammar and the canonical-property convention.`,
        );
      } else if (kind === 'slack') {
        console.log(
          `note: add a bot token with \`think serve creds add slack ${pattern}\` (reads from stdin or $THINK_SLACK_PAT). See docs/serve.md for bot setup (required scopes: channels:history, groups:history, channels:read, groups:read, reactions:read; add files:read, canvases:read, users:read to capture huddle transcripts).`,
        );
        console.log(
          `note: the closing-reaction convention is read from $THINK_SLACK_CLOSING_REACTION (default \`lock\`).`,
        );
      }
    } finally {
      db.close();
    }
  });

// `think serve set <kind> <pattern> [--event-kinds ...] [--curation ...] [--max-words ...]`
// (think-cli#119). The host-side way to change a live subscription's ingest
// settings. `unsubscribe` + `subscribe` would cascade its stored credential
// and its poll position away; this touches neither.
serveCommand
  .command('set')
  .description("Change a subscription's event kinds and curation mode in place")
  .argument('<kind>', 'Connector kind, e.g. `github`')
  .argument('<pattern>', 'Source pattern, e.g. `<owner>/<repo>` for github')
  .option('--event-kinds <kinds>', `${SERVE_KINDS_HELP}; or \`default\` to clear the list`)
  .option('--curation <mode>', `${SERVE_CURATION_HELP}; or \`default\` to clear the setting`)
  .option('--max-words <n>', `${SERVE_MAX_WORDS_HELP}; or \`default\` to clear the setting`)
  .action(async (kind: string, pattern: string, flags: ServeSettingsFlags) => {
    const { openDb } = await import('../serve/db.js');
    const { updateSubscriptionSettings } = await import('../serve/admin.js');
    const { SubscriptionSettingError } = await import('../lib/subscription-settings.js');

    const settings = serveSettingsFromFlags(flags, true);
    if (Object.keys(settings).length === 0) {
      console.error('set: nothing to change. Give at least one of --event-kinds, --curation, --max-words.');
      process.exitCode = 1;
      return;
    }
    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      let updated: ReturnType<typeof updateSubscriptionSettings>;
      try {
        updated = updateSubscriptionSettings(db, kind, pattern, settings);
      } catch (err) {
        if (err instanceof SubscriptionSettingError) {
          console.error(`set: ${err.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      if (updated === null) {
        console.error(`no subscription found for kind=${kind} pattern=${pattern}`);
        process.exitCode = 1;
        return;
      }
      console.log(`updated: kind=${kind} pattern=${pattern} (id=${updated.id})`);
      console.log(`settings: ${describeSubscriptionSettings(updated) ?? '(none set; proxy defaults apply)'}`);
      console.log(
        'note: applies from the next poll; the stored credential and poll position are unchanged. Events a narrower filter skipped are not ingested later if you widen it.',
      );
    } finally {
      db.close();
    }
  });

serveCommand
  .command('unsubscribe')
  .description('Remove a subscription from the running proxy')
  .argument('<kind>', 'Connector kind, e.g. `github`')
  .argument('<pattern>', 'Source pattern, e.g. `<owner>/<repo>` for github')
  .action(async (kind: string, pattern: string) => {
    const { openDb } = await import('../serve/db.js');
    const { removeSubscription } = await import('../serve/admin.js');

    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      const removed = removeSubscription(db, kind, pattern);
      if (removed === null) {
        // Soft-fail (exit 1) rather than throw so the message reads
        // cleanly without a stacktrace, but the non-zero exit lets
        // shell scripts detect the no-op.
        console.error(`no subscription found for kind=${kind} pattern=${pattern}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        `unsubscribed: kind=${kind} pattern=${pattern} (id=${removed.id}; events and credential cascaded)`,
      );
    } finally {
      db.close();
    }
  });

serveCommand
  .command('purge')
  .description('Delete proxy event rows (and their payloads) ingested before a date')
  .requiredOption('--before <date>', 'Delete events ingested before this date (2026-11-01, read as UTC midnight) or ISO timestamp')
  .addHelpText('after', `
Deletes curated and uncurated rows alike. Memories already written to the
cortex are not touched. Without this command the proxy clears a curated
row's payload after curation and deletes uncurated rows after
$THINK_EVENTS_RETENTION_DAYS days (default 30; 0 keeps them forever).
`)
  .action(async (opts: { before: string }) => {
    const { openDb } = await import('../serve/db.js');
    const { parsePurgeBefore, purgeEventsBefore, EventsRetentionError } = await import(
      '../serve/event-retention.js'
    );

    let before: Date;
    try {
      before = parsePurgeBefore(opts.before);
    } catch (err) {
      if (err instanceof EventsRetentionError) {
        console.error(`purge: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      const deleted = purgeEventsBefore(db, before);
      console.log(
        `purged ${deleted} event row(s) from ${DB_PATH} ingested before ${before.toISOString()}`,
      );
    } finally {
      db.close();
    }
  });

const credsCommand = serveCommand
  .command('creds')
  .description('Manage encrypted source credentials stored in the proxy vault.');

credsCommand
  .command('add')
  .description('Store or replace a credential for a proxy subscription')
  .argument('<kind>', 'Connector kind')
  .argument('<pattern>', 'Subscription pattern, e.g. `<owner>/<repo>` for github')
  .addHelpText('after', `
Reads the credential from the kind-specific env var (e.g. $THINK_GITHUB_PAT
for github), then $THINK_CRED_PLAINTEXT, or stdin.
`)
  .action(async (kind: string, pattern: string) => {
    const { openDb } = await import('../serve/db.js');
    const { createVault } = await import('../serve/vault/index.js');
    const { loadVaultKey } = await import('../serve/vault/key.js');
    const { setSubscriptionCredential } = await import('../serve/admin.js');

    // PAT source order: kind-specific env var first (e.g. THINK_GITHUB_PAT),
    // then generic THINK_CRED_PLAINTEXT (used by tests and for piping from
    // another secret manager), finally stdin. Stdin is the most operator-
    // friendly path interactively but the env paths are essential for
    // automated pipelines that can't drive a TTY.
    const envName = `THINK_${kind.toUpperCase()}_PAT`;
    let plaintext: string | undefined =
      process.env[envName] ?? process.env.THINK_CRED_PLAINTEXT;
    if (plaintext === undefined || plaintext === '') {
      plaintext = await readStdinTrimmed();
    }
    if (!plaintext || plaintext.length === 0) {
      console.error(
        `creds add: no credential provided. Set $${envName} or pipe the value on stdin.`,
      );
      process.exitCode = 1;
      return;
    }

    const DB_PATH = resolveDbPath();
    const db = openDb(DB_PATH);
    try {
      const vaultKey = loadVaultKey();
      const vault = createVault(vaultKey);
      const subId = setSubscriptionCredential(db, vault, kind, pattern, plaintext);
      console.log(
        `credential stored for kind=${kind} pattern=${pattern} (id=${subId})`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Defense in depth: scrub the plaintext from the message in case
      // the underlying error surfaced it. Vault and admin layers don't
      // include the plaintext, but a future contributor might.
      console.error(`creds add failed: ${message.replace(plaintext!, '***')}`);
      process.exitCode = 1;
    } finally {
      db.close();
    }
  });

/**
 * Reads stdin to EOF and returns the trimmed contents, or `undefined` if
 * stdin was a TTY (no piped input). Used by `creds add` for the operator
 * who pipes a PAT via `cat token.txt | think serve creds add github octo/widget`.
 *
 * TTY check avoids hanging when run without piped input.
 */
async function readStdinTrimmed(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}
