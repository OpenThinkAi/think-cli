/**
 * Tests for connectDaemon() — AGT-282
 *
 * These tests use a real in-process net.Server to stand in for the daemon,
 * exercising the full connect/retry/RPC path without spawning a real daemon.
 *
 * Spawn injection: connectDaemon accepts a `_spawnOverride` option so tests
 * can start an in-process echo server instead of forking a real child process.
 * This sidesteps the ESM vi.spyOn restriction on node:child_process.
 *
 * POSIX-only (Unix socket path). Windows (TCP) is skipped.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpThinkHome(): string {
  return mkdtempSync(join(tmpdir(), 'think-client-test-'));
}

/**
 * Spin up a minimal JSON-line echo server on `socketPath`.
 * For every valid request it returns `{ request_id, result: { echo: method } }`.
 */
function startEchoServer(socketPath: string): Promise<{
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const req = JSON.parse(line) as Record<string, unknown>;
            const rid = req['request_id'] ?? '';
            const method = req['method'] ?? '';
            socket.write(
              JSON.stringify({ request_id: rid, result: { echo: method } }) + '\n',
            );
          } catch {
            // Ignore malformed lines in this test server.
          }
        }
      });
      socket.on('error', () => { /* swallow for clean test teardown */ });
    });

    server.once('error', reject);
    server.listen(socketPath, () => {
      resolve({
        close: () =>
          new Promise<void>((res) => {
            // Destroy all active sockets first so server.close() resolves promptly.
            for (const s of sockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Tests: connect to an already-running daemon
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'connectDaemon — connect to an already-running daemon',
  () => {
    let thinkHome: string;
    let originalThinkHome: string | undefined;
    let echoServer: { close: () => Promise<void> } | null = null;

    beforeEach(async () => {
      originalThinkHome = process.env.THINK_HOME;
      thinkHome = tmpThinkHome();
      process.env.THINK_HOME = thinkHome;
    });

    afterEach(async () => {
      if (echoServer) {
        await echoServer.close().catch(() => {});
        echoServer = null;
      }
      if (originalThinkHome === undefined) delete process.env.THINK_HOME;
      else process.env.THINK_HOME = originalThinkHome;
      rmSync(thinkHome, { recursive: true, force: true });
    });

    it('connects and issues an RPC call to an already-running echo server', async () => {
      const socketPath = join(thinkHome, 'daemon.sock');
      echoServer = await startEchoServer(socketPath);

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const client = await connectDaemon();

      try {
        const result = await client.call('ping', {});
        expect(result).toMatchObject({ echo: 'ping' });
      } finally {
        client.close();
      }
    }, 10_000);

    it('multiplexes concurrent RPC calls over one connection', async () => {
      const socketPath = join(thinkHome, 'daemon.sock');
      echoServer = await startEchoServer(socketPath);

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const client = await connectDaemon();

      try {
        const results = await Promise.all([
          client.call('recall', { query: 'foo' }),
          client.call('sync', { content: 'bar' }),
          client.call('status', {}),
        ]);

        expect(results[0]).toMatchObject({ echo: 'recall' });
        expect(results[1]).toMatchObject({ echo: 'sync' });
        expect(results[2]).toMatchObject({ echo: 'status' });
      } finally {
        client.close();
      }
    }, 10_000);

    it('rejects with a timeout error when the server never responds', async () => {
      const socketPath = join(thinkHome, 'daemon.sock');
      const activeSockets: net.Socket[] = [];

      // Server that accepts connections but never sends responses.
      const silentServer = await new Promise<net.Server>((resolve, reject) => {
        const server = net.createServer((socket) => {
          activeSockets.push(socket);
          socket.on('error', () => {});
        });
        server.once('error', reject);
        server.listen(socketPath, () => resolve(server));
      });

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const client = await connectDaemon();

      try {
        await expect(
          client.call('ping', {}, 200 /* ms — short timeout for test speed */),
        ).rejects.toThrow(/timed out/);
      } finally {
        client.close();
        // Destroy active sockets then close the server.
        for (const s of activeSockets) s.destroy();
        await new Promise<void>((res) => silentServer.close(() => res()));
      }
    }, 10_000);
  },
);

// ---------------------------------------------------------------------------
// Tests: spawn-or-connect path
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'connectDaemon — spawn-or-connect path',
  () => {
    let thinkHome: string;
    let originalThinkHome: string | undefined;
    let echoServer: { close: () => Promise<void> } | null = null;

    beforeEach(() => {
      originalThinkHome = process.env.THINK_HOME;
      thinkHome = tmpThinkHome();
      process.env.THINK_HOME = thinkHome;
    });

    afterEach(async () => {
      if (echoServer) {
        await echoServer.close().catch(() => {});
        echoServer = null;
      }
      if (originalThinkHome === undefined) delete process.env.THINK_HOME;
      else process.env.THINK_HOME = originalThinkHome;
      rmSync(thinkHome, { recursive: true, force: true });
    });

    it('retries after spawn and connects once the server becomes available', async () => {
      const socketPath = join(thinkHome, 'daemon.sock');
      const { connectDaemon } = await import('../../src/lib/daemon-client.js');

      // _spawnOverride starts the echo server after 150ms, simulating a daemon
      // that needs a moment to bind its socket.
      const spawnOverride = (): void => {
        setTimeout(async () => {
          echoServer = await startEchoServer(socketPath).catch(() => null) as typeof echoServer;
        }, 150);
      };

      const client = await connectDaemon({ _spawnOverride: spawnOverride });
      try {
        const result = await client.call('ping', {});
        expect(result).toMatchObject({ echo: 'ping' });
      } finally {
        client.close();
      }
    }, 10_000);

    it('throws the "daemon failed to start" error when no server ever comes up', async () => {
      const { connectDaemon } = await import('../../src/lib/daemon-client.js');

      // _spawnOverride does nothing — no server ever binds.
      // Use a short _spawnTimeoutOverride so the test completes quickly (the
      // production timeout is 90s to accommodate slow embed-model warmup).
      await expect(
        connectDaemon({ _spawnOverride: () => {}, _spawnTimeoutOverride: 500 }),
      ).rejects.toThrow(/daemon failed to start/);
    }, 10_000);
  },
);

// ---------------------------------------------------------------------------
// Tests: spawn: false — AGT-2842 (the hook never starts the daemon)
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'connectDaemon — spawn: false',
  () => {
    let thinkHome: string;
    let originalThinkHome: string | undefined;
    let echoServer: { close: () => Promise<void> } | null = null;

    beforeEach(() => {
      originalThinkHome = process.env.THINK_HOME;
      thinkHome = mkdtempSync(join(tmpdir(), 'think-client-nospawn-'));
      process.env.THINK_HOME = thinkHome;
    });

    afterEach(async () => {
      if (echoServer) {
        await echoServer.close().catch(() => {});
        echoServer = null;
      }
      if (originalThinkHome === undefined) delete process.env.THINK_HOME;
      else process.env.THINK_HOME = originalThinkHome;
      rmSync(thinkHome, { recursive: true, force: true });
    });

    it('throws DaemonUnavailableError at once and spawns nothing when the daemon is down', async () => {
      const { connectDaemon, DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');

      let spawned = false;
      const started = Date.now();
      let caught: unknown;
      try {
        // The 60s window would be waited out if spawn: false were ignored.
        await connectDaemon({
          spawn: false,
          _spawnOverride: () => { spawned = true; },
          _spawnTimeoutOverride: 60_000,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DaemonUnavailableError);
      expect((caught as Error).message).toMatch(/daemon is not running/);
      expect(spawned).toBe(false);
      expect(Date.now() - started).toBeLessThan(400);
      // No spawn lock was taken either.
      expect(existsSync(join(thinkHome, 'daemon.spawn.lock'))).toBe(false);
    }, 10_000);

    it('connects normally when the daemon is already running', async () => {
      const socketPath = join(thinkHome, 'daemon.sock');
      echoServer = await startEchoServer(socketPath);
      const { connectDaemon } = await import('../../src/lib/daemon-client.js');

      const client = await connectDaemon({ spawn: false });
      try {
        expect(await client.call('ping', {})).toMatchObject({ echo: 'ping' });
      } finally {
        client.close();
      }
    }, 10_000);
  },
);

// ---------------------------------------------------------------------------
// Tests: DaemonUnavailableError — AGT-289
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'connectDaemon — DaemonUnavailableError (degraded mode)',
  () => {
    let thinkHome: string;
    let originalThinkHome: string | undefined;

    beforeEach(() => {
      originalThinkHome = process.env.THINK_HOME;
      thinkHome = mkdtempSync(join(tmpdir(), 'think-client-degraded-'));
      process.env.THINK_HOME = thinkHome;
    });

    afterEach(() => {
      if (originalThinkHome === undefined) delete process.env.THINK_HOME;
      else process.env.THINK_HOME = originalThinkHome;
      rmSync(thinkHome, { recursive: true, force: true });
    });

    it('throws DaemonUnavailableError (not plain Error) on spawn timeout', async () => {
      const { connectDaemon, DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');

      let caught: unknown;
      try {
        // Use a short _spawnTimeoutOverride so the test completes quickly
        // (the production timeout is 90s to accommodate slow embed-model warmup).
        await connectDaemon({ _spawnOverride: () => {}, _spawnTimeoutOverride: 500 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DaemonUnavailableError);
      const err = caught as InstanceType<typeof DaemonUnavailableError>;
      expect(err.name).toBe('DaemonUnavailableError');
      expect(err.message).toMatch(/daemon failed to start/);
      // logPath should point inside the thinkHome dir.
      expect(err.logPath).toContain(thinkHome);
      expect(err.logPath).toContain('daemon.log');
    }, 10_000);

    it('DaemonUnavailableError thrown by _spawnOverride propagates with logPath intact', async () => {
      // When _spawnOverride throws DaemonUnavailableError (simulating the
      // binary-not-found branch in spawnDaemon), connectDaemon lets it propagate
      // rather than swallowing or wrapping it. This verifies the propagation
      // contract so callers can safely catch DaemonUnavailableError from any
      // throw site inside the connection path.
      const { connectDaemon, DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');

      const fakeLogPath = join(thinkHome, 'daemon.log');
      let caught: unknown;
      try {
        await connectDaemon({
          _spawnOverride: () => {
            throw new DaemonUnavailableError(
              `daemon binary not found at /fake/path — run \`npm run build\` first`,
              fakeLogPath,
            );
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DaemonUnavailableError);
      const err = caught as InstanceType<typeof DaemonUnavailableError>;
      expect(err.message).toMatch(/binary not found/);
      expect(err.logPath).toBe(fakeLogPath);
    }, 10_000);

    it('is distinguishable from generic Error by instanceof check', async () => {
      // Callers (recall, sync, retro) use `instanceof DaemonUnavailableError`
      // to decide whether to degrade silently or surface an unexpected error.
      const { connectDaemon, DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');

      let caught: unknown;
      try {
        // Use a short _spawnTimeoutOverride so the test completes quickly
        // (the production timeout is 90s to accommodate slow embed-model warmup).
        await connectDaemon({ _spawnOverride: () => {}, _spawnTimeoutOverride: 500 });
      } catch (err) {
        caught = err;
      }

      // Must be instance of DaemonUnavailableError specifically (not just Error).
      expect(caught).toBeInstanceOf(DaemonUnavailableError);
      // Must also pass plain Error check (it extends Error).
      expect(caught).toBeInstanceOf(Error);
      // A plain Error must NOT satisfy DaemonUnavailableError instanceof.
      expect(new Error('plain')).not.toBeInstanceOf(DaemonUnavailableError);
    }, 10_000);
  },
);

// ---------------------------------------------------------------------------
// SPAWN_TIMEOUT_MS sanity check (alpha.6)
//
// The daemon now blocks "ready" until the embedding model is loaded (~34s).
// The spawn-or-connect retry window must be long enough to survive that.
// ---------------------------------------------------------------------------

describe('connectDaemon — SPAWN_TIMEOUT_MS is >= 60s', () => {
  it('SPAWN_TIMEOUT_MS is at least 60000ms to accommodate slow daemon startup', async () => {
    const { SPAWN_TIMEOUT_MS } = await import('../../src/lib/daemon-client.js');
    expect(SPAWN_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });
});

// ---------------------------------------------------------------------------
// Tests: spawn-race protection (issue #60)
//
// Two concurrent CLI invocations during the embed-model warmup window must
// NOT both spawn a daemon. The fix layers two checks before doSpawn():
//   1. PID file says a daemon is already alive → skip spawn.
//   2. Spawn lockfile says another CLI is mid-spawn → skip spawn.
// ---------------------------------------------------------------------------

describe.skipIf(process.platform === 'win32')(
  'connectDaemon — spawn-race protection (#60)',
  () => {
    let thinkHome: string;
    let originalThinkHome: string | undefined;
    let echoServer: { close: () => Promise<void> } | null = null;

    beforeEach(() => {
      originalThinkHome = process.env.THINK_HOME;
      thinkHome = tmpThinkHome();
      process.env.THINK_HOME = thinkHome;
    });

    afterEach(async () => {
      if (echoServer) {
        await echoServer.close().catch(() => {});
        echoServer = null;
      }
      if (originalThinkHome === undefined) delete process.env.THINK_HOME;
      else process.env.THINK_HOME = originalThinkHome;
      rmSync(thinkHome, { recursive: true, force: true });
    });

    it('skips spawn when a live daemon PID file already exists', async () => {
      // Simulate a daemon mid-warmup: PID file written by daemon, socket not
      // yet bound. The PID points at our own process so kill(pid, 0) reports
      // alive — that's exactly what isDaemonRunning() would see for a peer
      // daemon process that's still warming up.
      const pidPath = join(thinkHome, 'daemon.pid');
      writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');

      let spawnCallCount = 0;
      const socketPath = join(thinkHome, 'daemon.sock');

      // _spawnOverride increments a counter so the test can assert it was
      // NOT called. After the lock check we bind the echo server directly
      // (simulating the in-flight daemon binding its socket) so the retry
      // loop succeeds.
      const spawnOverride = (): void => {
        spawnCallCount++;
      };
      // Start the echo server after a short delay to mimic the in-flight
      // daemon finally binding its socket.
      setTimeout(async () => {
        echoServer = await startEchoServer(socketPath).catch(() => null) as typeof echoServer;
      }, 100);

      const client = await connectDaemon({ _spawnOverride: spawnOverride });
      try {
        const result = await client.call('ping', {});
        expect(result).toMatchObject({ echo: 'ping' });
        expect(spawnCallCount).toBe(0);
      } finally {
        client.close();
      }
    }, 10_000);

    it('skips spawn when another CLI holds the spawn lock', async () => {
      // Simulate another CLI mid-spawn: write a spawn lock pointing at a
      // live PID (our own) with a current timestamp.
      const lockPath = join(thinkHome, 'daemon.spawn.lock');
      writeFileSync(lockPath, `${process.pid}:${Date.now()}\n`, { mode: 0o600 });

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const socketPath = join(thinkHome, 'daemon.sock');

      let spawnCallCount = 0;
      const spawnOverride = (): void => {
        spawnCallCount++;
      };
      // The "other CLI's" daemon eventually binds.
      setTimeout(async () => {
        echoServer = await startEchoServer(socketPath).catch(() => null) as typeof echoServer;
      }, 100);

      const client = await connectDaemon({ _spawnOverride: spawnOverride });
      try {
        const result = await client.call('ping', {});
        expect(result).toMatchObject({ echo: 'ping' });
        expect(spawnCallCount).toBe(0);
      } finally {
        client.close();
      }
    }, 10_000);

    it('reclaims a stale spawn lock (dead holder PID) and spawns', async () => {
      // PID 1 is init (always alive) — use a clearly-dead PID instead. Picking
      // a high PID minimizes the chance of collision with a real process on
      // CI runners; if it happens to be taken, kill(pid, 0) returning EPERM
      // would treat it as alive and this test would (correctly) fail loudly.
      const deadPid = 999_999;
      const lockPath = join(thinkHome, 'daemon.spawn.lock');
      writeFileSync(lockPath, `${deadPid}:${Date.now()}\n`, { mode: 0o600 });

      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const socketPath = join(thinkHome, 'daemon.sock');

      let spawnCallCount = 0;
      const spawnOverride = (): void => {
        spawnCallCount++;
        setTimeout(async () => {
          echoServer = await startEchoServer(socketPath).catch(() => null) as typeof echoServer;
        }, 50);
      };

      const client = await connectDaemon({ _spawnOverride: spawnOverride });
      try {
        const result = await client.call('ping', {});
        expect(result).toMatchObject({ echo: 'ping' });
        expect(spawnCallCount).toBe(1);
      } finally {
        client.close();
      }
    }, 10_000);

    it('releases its own spawn lock after a successful connect', async () => {
      const { connectDaemon } = await import('../../src/lib/daemon-client.js');
      const socketPath = join(thinkHome, 'daemon.sock');
      const lockPath = join(thinkHome, 'daemon.spawn.lock');

      const spawnOverride = (): void => {
        // The lock should exist *during* spawn — verify mid-flight.
        expect(existsSync(lockPath)).toBe(true);
        const raw = readFileSync(lockPath, 'utf8');
        expect(raw.startsWith(`${process.pid}:`)).toBe(true);
        setTimeout(async () => {
          echoServer = await startEchoServer(socketPath).catch(() => null) as typeof echoServer;
        }, 50);
      };

      const client = await connectDaemon({ _spawnOverride: spawnOverride });
      try {
        await client.call('ping', {});
        // After connectDaemon resolves, the lock must be gone so subsequent
        // CLI calls don't have to wait for it to expire.
        expect(existsSync(lockPath)).toBe(false);
      } finally {
        client.close();
      }
    }, 10_000);

    it('releases the spawn lock when the spawn timeout expires', async () => {
      const { connectDaemon, DaemonUnavailableError } = await import('../../src/lib/daemon-client.js');
      const lockPath = join(thinkHome, 'daemon.spawn.lock');

      await expect(
        connectDaemon({ _spawnOverride: () => {}, _spawnTimeoutOverride: 300 }),
      ).rejects.toBeInstanceOf(DaemonUnavailableError);

      // Lock must be released even on failure so subsequent CLIs can retry.
      expect(existsSync(lockPath)).toBe(false);
    }, 10_000);
  },
);
