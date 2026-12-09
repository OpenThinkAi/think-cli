import { Command } from 'commander';
import fs from 'node:fs';
import chalk from 'chalk';
import { getEntries, type Entry } from '../db/queries.js';
import { getConfig } from '../lib/config.js';
import { closeDb } from '../db/client.js';

export const exportCommand = new Command('export')
  .description('Export entries as a sync bundle (file-based sync)')
  .option('-o, --output <file>', 'Write to file instead of stdout')
  .option('--since <date>', 'Export entries since date (ISO or YYYY-MM-DD)')
  .option('-n, --limit <n>', 'Max entries to export (default: all)')
  .action((opts: { output?: string; since?: string; limit?: string }) => {
    const config = getConfig();
    const entries = getEntries({
      since: opts.since ? new Date(opts.since) : undefined,
      limit: opts.limit ? parseInt(opts.limit, 10) : 10000,
    });

    if (entries.length === 0) {
      console.error(chalk.dim('No entries to export.'));
      closeDb();
      return;
    }

    // Sort oldest-first for natural timeline order
    entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const bundle = {
      format: 'think-sync-bundle',
      version: 2,
      peerId: config.peerId,
      exportedAt: new Date().toISOString(),
      entryCount: entries.length,
      entries,
    };

    const json = JSON.stringify(bundle, null, 2);

    if (opts.output) {
      // The bundle holds every exported entry in full plus this machine's
      // peer id, in plaintext: owner-only. `mode` covers a new file; an
      // existing regular file is tightened BEFORE the write so the bundle is
      // never readable under its old permissions. Devices and pipes
      // (`-o /dev/stdout`, `/dev/null`) are left alone.
      let unrestricted: string | null = null;
      try {
        if (fs.statSync(opts.output).isFile()) fs.chmodSync(opts.output, 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          unrestricted = err instanceof Error ? err.message : String(err);
        }
      }
      fs.writeFileSync(opts.output, json, { encoding: 'utf-8', mode: 0o600 });
      if (unrestricted) {
        console.error(
          chalk.yellow('⚠') + ` Could not restrict ${opts.output} to owner-only (${unrestricted}); it keeps its existing permissions.`,
        );
      }
      console.log(chalk.green('✓') + ` Exported ${entries.length} entries to ${opts.output}`);
      if (opts.since) {
        console.log(chalk.dim(`  since: ${opts.since}`));
      }
    } else {
      process.stdout.write(json + '\n');
    }

    closeDb();
  });
