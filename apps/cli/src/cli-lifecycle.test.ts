// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Instance lifecycle (offline): backup / restore / clone, scheduled backups + GFS retention, outbound mail and the environment editor.
 *
 * Split out of the original monolithic `cli.test.ts`; the shared offline
 * {@link ActionDeps} builder + fixtures live in `cli-test-support`. The test
 * bodies are unchanged.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupManifest, BackupSchedulePolicy, TrustedKeysFile } from '@tpfwb/manager-schemas';
import { filesForBackupArea } from '@tpfwb/manager-backup';
import { RecordingComposeRunner, type ComposeResult } from '@tpfwb/manager-docker';
import { LockStore, ManifestStore, generateInstanceSecrets, instancePaths, serverInventoryPath, writeInstanceSecrets } from '@tpfwb/manager-instances';
import { instanceBackup, instanceBackupPrune, instanceBackupScheduleGet, instanceBackupScheduleSet, instanceClone, instanceGetEnv, instanceGetMailer, instanceInstall, instanceList, instanceLogs, instanceEnable, instanceRemove, instanceRestore, instanceSetAddress, instanceSetEnv, instanceSetMailer, instanceSetName, instanceSupportBundle, serverInit, serverPurge, serverRunScheduledBackups } from '@tpfwb/manager-app-actions';
import type { ActionDeps } from '@tpfwb/manager-app-actions';
import { buildActionDeps, parseEnv, readExample } from './cli-test-support.js';
import { registerInstance } from './commands/instance.js';
import { formatSteps } from './output.js';
import { operationsDir } from './server-busy.js';

let root: string;
let trustedKeys: TrustedKeysFile;
let runner: RecordingComposeRunner;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tpfwb-manager-cli-'));
  trustedKeys = JSON.parse(await readExample('trusted-keys.json')) as TrustedKeysFile;
  runner = new RecordingComposeRunner();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const makeDeps = (): Promise<ActionDeps> => buildActionDeps({ root, trustedKeys, runner });

describe('instance lifecycle (offline)', () => {
  /**
   * A deps variant whose runner answers mysqldump and that can archive/remove/restore volumes.
   * `answer` may reply to (or throw for) any compose call first; returning `undefined`
   * falls through to the defaults (a dump for mysqldump, empty output otherwise).
   */
  async function lifecycleDeps(answer?: (args: string[]) => ComposeResult | undefined): Promise<{
    d: ActionDeps;
    runner: RecordingComposeRunner;
    removedVolumes: string[];
    extracted: { tgz: string; volumeName: string }[];
    copied: { from: string; to: string }[];
    imported: string[];
  }> {
    const base = await makeDeps();
    const removedVolumes: string[] = [];
    const extracted: { tgz: string; volumeName: string }[] = [];
    const copied: { from: string; to: string }[] = [];
    const imported: string[] = [];
    const respond = (args: string[]): ComposeResult =>
      answer?.(args) ??
      (args.join(' ').includes('mysqldump') ? { stdout: '-- dump\n', stderr: '' } : { stdout: '', stderr: '' });
    const lifecycleRunner = new RecordingComposeRunner(respond);
    const d: ActionDeps = {
      ...base,
      runner: lifecycleRunner,
      archiveVolume: async (_volumeName, outFile) => {
        await writeFile(outFile, 'archive-bytes');
      },
      removeVolumes: async (names) => {
        removedVolumes.push(...names);
      },
      extractVolume: async (tgz, volumeName) => {
        extracted.push({ tgz: path.basename(tgz), volumeName });
      },
      copyVolume: async (from, to) => {
        copied.push({ from, to });
      },
      importDatabase: async (_instanceDir, sqlFile) => {
        imported.push(path.basename(sqlFile));
      },
    };
    return { d, runner: lifecycleRunner, removedVolumes, extracted, copied, imported };
  }

  async function installWebsite1(d: ActionDeps): Promise<void> {
    await serverInit(d, { serverId: 's1', mode: 'production', letsencryptEmail: 'ops@example.ch' });
    await instanceInstall(d, {
      instanceId: 'website1',
      displayName: 'Website 1',
      mode: 'production',
      domain: 'website1.example.ch',
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });
  }

  it('backup writes a checksummed manifest covering every required area', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    const res = await instanceBackup(d, 'website1');
    expect(res.backupId).toMatch(/^backup-\d{8}-website1-\d{3}$/);
    expect(res.manifest.includedAreas).toEqual(
      expect.arrayContaining(['database', 'uploads', 'plugin_artifacts', 'manifest', 'lock']),
    );
    expect(res.manifest.files.length).toBeGreaterThan(0);
    for (const f of res.manifest.files) expect(f.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);

    // An area name is a promise: every file each included area is made of is
    // part of the backup (and so checksummed) — this is what restore checks.
    const listed = res.manifest.files.map((f) => f.path);
    for (const area of res.manifest.includedAreas) {
      for (const file of filesForBackupArea(area)) expect(listed).toContain(file);
    }
    expect(listed).toEqual(expect.arrayContaining(['form_files.tgz', 'assets.tgz']));

    // The dump was produced in the db container and persisted.
    const dump = await readFile(path.join(res.backupDir, 'database.sql'), 'utf8');
    expect(dump).toContain('-- dump');
  });

  it('an online backup never stops the instance or touches maintenance mode', async () => {
    const { d, runner } = await lifecycleDeps();
    await installWebsite1(d);
    const from = runner.calls.length;

    const res = await instanceBackup(d, 'website1', { mode: 'online' });

    const calls = runner.calls.slice(from).map((c) => c.args.join(' '));
    expect(calls.some((c) => c.startsWith('stop') || c.startsWith('start'))).toBe(false);
    expect(calls.some((c) => c.includes('tpfwb:maintenance'))).toBe(false);
    expect(res.manifest.mode).toBe('online');
  });

  describe('maintenance backups quiet the writers (hybrid: maintenance mode, else stop)', () => {
    const BASE = 'exec -T backend php bin/console tpfwb:maintenance';
    const STATUS = `${BASE} --format=json`;
    const ENABLE = `${BASE} --enable --message=Backup in progress --actor=tpfwb-manager`;
    const DISABLE = `${BASE} --disable --actor=tpfwb-manager`;
    const isDump = (c: string): boolean => c.includes('mysqldump');
    const callsSince = (r: RecordingComposeRunner, from: number): string[] =>
      r.calls.slice(from).map((c) => c.args.join(' '));
    /** A healthy backend: answers the JSON probe (`--format=json`). */
    const backendAnswers =
      (state: 'disabled' | 'ENABLED') =>
      (args: string[]): ComposeResult | undefined =>
        args.join(' ') === STATUS
          ? {
              stdout:
                JSON.stringify({
                  enabled: state === 'ENABLED',
                  forced_by_env: false,
                  message: '',
                  since: '',
                  updated_by: '',
                }) + '\n',
              stderr: '',
            }
          : undefined;

    it('switches the site to maintenance mode and pauses ONLY worker + scheduler; the backend never restarts', async () => {
      const { d, runner } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      const from = runner.calls.length;

      const res = await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      const at = (c: string): number => calls.indexOf(c);
      // probe -> maintenance on -> pause background services -> dump -> maintenance off -> resume them
      expect(at(STATUS)).toBeGreaterThanOrEqual(0);
      expect(at(ENABLE)).toBeGreaterThan(at(STATUS));
      expect(at('stop worker scheduler')).toBeGreaterThan(at(ENABLE));
      const dump = calls.findIndex(isDump);
      expect(dump).toBeGreaterThan(at('stop worker scheduler'));
      expect(at(DISABLE)).toBeGreaterThan(dump);
      expect(at('start worker scheduler')).toBeGreaterThan(at(DISABLE));
      expect(calls.some((c) => /^(stop|start) .*backend/.test(c))).toBe(false);
      expect(res.manifest.mode).toBe('maintenance');
    });

    it('leaves maintenance mode on when an operator had already turned it on', async () => {
      const { d, runner } = await lifecycleDeps(backendAnswers('ENABLED'));
      await installWebsite1(d);
      const from = runner.calls.length;

      await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      expect(calls).not.toContain(ENABLE);
      expect(calls).not.toContain(DISABLE);
      expect(calls).toContain('stop worker scheduler');
      expect(calls).toContain('start worker scheduler');
    });

    it('stops the backend too when it cannot be reached, so a broken instance can still be backed up', async () => {
      const { d, runner } = await lifecycleDeps((args) => {
        // What `docker compose exec` does against a crashed container.
        if (args.join(' ') === STATUS) throw new Error('service "backend" is not running');
        return undefined;
      });
      await installWebsite1(d);
      const from = runner.calls.length;

      const res = await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      const stop = calls.indexOf('stop backend worker scheduler');
      const dump = calls.findIndex(isDump);
      const start = calls.indexOf('start backend worker scheduler');
      expect(stop).toBeGreaterThanOrEqual(0);
      expect(dump).toBeGreaterThan(stop);
      expect(start).toBeGreaterThan(dump);
      expect(calls).not.toContain(ENABLE);
      // The writers WERE quiet, so the manifest may say so.
      expect(res.manifest.mode).toBe('maintenance');
    });

    it('does not guess from an answer it cannot read: it stops the backend instead', async () => {
      const { d, runner } = await lifecycleDeps((args) =>
        args.join(' ') === STATUS ? { stdout: 'Command "tpfwb:maintenance" is not defined.\n', stderr: '' } : undefined,
      );
      await installWebsite1(d);
      const from = runner.calls.length;

      await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      expect(calls).toContain('stop backend worker scheduler');
      expect(calls).toContain('start backend worker scheduler');
      expect(calls).not.toContain(ENABLE);
    });

    it('resumes everything when the backup itself fails, and reports the real error', async () => {
      const { d, runner } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      const from = runner.calls.length;
      const failing: ActionDeps = {
        ...d,
        archiveVolume: async () => {
          throw new Error('disk full');
        },
      };

      await expect(instanceBackup(failing, 'website1')).rejects.toThrow('disk full');

      const calls = callsSince(runner, from);
      expect(calls).toContain(DISABLE);
      expect(calls).toContain('start worker scheduler');
    });

    it('a failed backup leaves no dump behind and keeps the earlier backup', async () => {
      // Regression (F829): without a manifest, retention never deleted the folder.
      const { d } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      const good = await instanceBackup(d, 'website1');
      const { backupsDir } = instancePaths('website1', root);
      let dumpWasThere = false;
      const failing: ActionDeps = {
        ...d,
        archiveVolume: async (_volume, outFile) => {
          dumpWasThere = (await readFile(path.join(path.dirname(outFile), 'database.sql'), 'utf8')).length > 0;
          throw new Error('disk full');
        },
      };

      await expect(instanceBackup(failing, 'website1')).rejects.toThrow('disk full');
      expect(dumpWasThere).toBe(true);
      expect(await readdir(backupsDir)).toEqual([good.backupId]);
    });

    it('reports a failed resume TOGETHER with the backup error (it used to hide the real error)', async () => {
      let breakStart = false;
      const { d } = await lifecycleDeps((args) => {
        const joined = args.join(' ');
        if (joined === STATUS) return backendAnswers('disabled')(args);
        if (breakStart && joined === 'start worker scheduler') throw new Error('docker daemon not responding');
        return undefined;
      });
      await installWebsite1(d);
      breakStart = true;
      const failing: ActionDeps = {
        ...d,
        archiveVolume: async () => {
          throw new Error('disk full');
        },
      };

      const err = await instanceBackup(failing, 'website1').then(
        () => new Error('expected the backup to fail'),
        (e: unknown) => e as Error,
      );

      expect(err.message).toContain('disk full');
      expect(err.message).toContain('The instance could not be fully resumed afterwards');
      expect(err.message).toContain('Worker & scheduler could not be started again');
      expect(err.message).toContain('docker daemon not responding');
      expect(err.message).toContain('docker compose -f ');
      expect(err.message).toContain('start worker scheduler');
    });

    it('keeps a complete backup but fails loudly when the site cannot leave maintenance mode', async () => {
      let breakDisable = false;
      const { d } = await lifecycleDeps((args) => {
        const joined = args.join(' ');
        if (joined === STATUS) return backendAnswers('disabled')(args);
        if (breakDisable && joined === DISABLE) throw new Error('backend crashed');
        return undefined;
      });
      await installWebsite1(d);
      breakDisable = true;

      const err = await instanceBackup(d, 'website1').then(
        () => new Error('expected the backup to report the stuck maintenance mode'),
        (e: unknown) => e as Error,
      );

      expect(err.message).toMatch(/Backup backup-\d{8}-website1-001 was written and is complete, but the instance could not be fully resumed/);
      expect(err.message).toContain('Maintenance mode could not be switched off');
      expect(err.message).toContain('backend crashed');
      expect(err.message).toContain('tpfwb:maintenance --disable');
      // The backup itself is valid: manifest written, listed, restorable.
      const backupsDir = instancePaths('website1', root).backupsDir;
      const [dir] = await readdir(backupsDir);
      const written = JSON.parse(await readFile(path.join(backupsDir, dir!, 'backup-manifest.json'), 'utf8')) as BackupManifest;
      expect(written.mode).toBe('maintenance');
      expect(written.includedAreas).toContain('uploads');
    });

    it('undoes a half-started pause: maintenance mode goes off again when the worker cannot be stopped', async () => {
      let breakStop = false;
      const { d, runner } = await lifecycleDeps((args) => {
        const joined = args.join(' ');
        if (joined === STATUS) return backendAnswers('disabled')(args);
        if (breakStop && joined === 'stop worker scheduler') throw new Error('stop timed out');
        return undefined;
      });
      await installWebsite1(d);
      breakStop = true;
      const from = runner.calls.length;

      await expect(instanceBackup(d, 'website1')).rejects.toThrow('stop timed out');

      const calls = callsSince(runner, from);
      expect(calls.indexOf(DISABLE)).toBeGreaterThan(calls.indexOf(ENABLE));
      expect(calls.some(isDump)).toBe(false);
      // Nothing was dumped, so no half-written backup directory is left behind.
      expect(await readdir(instancePaths('website1', root).backupsDir).catch(() => [])).toEqual([]);
    });

    it('waits for the backend after it had to be stopped, and fails loudly if it never answers', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      let probes = 0;
      const neverUp: ActionDeps = {
        ...d,
        sleep: async () => {},
        probeHealth: async () => {
          probes++;
          return [{ service: 'backend', ok: false, detail: 'HTTP 503' }];
        },
      };

      const err = await instanceBackup(neverUp, 'website1').then(
        () => new Error('expected the health wait to fail'),
        (e: unknown) => e as Error,
      );

      expect(probes).toBe(12);
      expect(err.message).toMatch(/was written and is complete, but the instance could not be fully resumed/);
      expect(err.message).toContain('did not report healthy within 60 s');
      expect(err.message).toContain('tpfwb-manager instance health website1');
    });

    it('returns as soon as the restarted backend is healthy', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      let probes = 0;
      const warmingUp: ActionDeps = {
        ...d,
        sleep: async () => {},
        probeHealth: async () => {
          probes++;
          return probes < 3
            ? [{ service: 'backend', ok: false }]
            : [
                { service: 'backend', ok: true },
                { service: 'frontend', ok: true },
              ];
        },
      };

      const res = await instanceBackup(warmingUp, 'website1');

      expect(probes).toBe(3);
      expect(res.manifest.mode).toBe('maintenance');
    });

    it('does not wait for health when the backend never stopped (maintenance-mode path)', async () => {
      const { d } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      let probes = 0;
      const counting: ActionDeps = {
        ...d,
        probeHealth: async () => {
          probes++;
          return [{ service: 'backend', ok: true }];
        },
      };

      await instanceBackup(counting, 'website1');

      expect(probes).toBe(0);
    });

    it('refuses a maintenance backup of an instance that is not running, and writes nothing', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await instanceRemove(d, 'website1', { mode: 'disable' });

      await expect(instanceBackup(d, 'website1')).rejects.toThrow(/instance is disabled.*Enable it first/s);
      expect(await readdir(instancePaths('website1', root).backupsDir).catch(() => [])).toEqual([]);
    });

    it('refuses to call a backup "maintenance" when the instance status cannot be read (an online backup is the way out)', async () => {
      const { d, runner } = await lifecycleDeps();
      await installWebsite1(d);
      await rm(serverInventoryPath(root), { force: true });
      const from = runner.calls.length;

      await expect(instanceBackup(d, 'website1')).rejects.toThrow(/status is unknown.*--online/s);
      expect(runner.calls.length).toBe(from);
      expect(await readdir(instancePaths('website1', root).backupsDir).catch(() => [])).toEqual([]);

      const online = await instanceBackup(d, 'website1', { mode: 'online' });
      expect(online.manifest.mode).toBe('online');
    });

    it('keeps a quiesce journal on disk while the dump runs (maintenance path) and removes it after a clean backup', async () => {
      let sawJournalDuringDump = false;
      const { d } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      const journalPath = instancePaths('website1', root).quiesceJournalPath;
      const watching: ActionDeps = {
        ...d,
        runner: {
          async run(instanceDir, args) {
            if (args.join(' ').includes('mysqldump')) {
              const parsed = JSON.parse(await readFile(journalPath, 'utf8')) as {
                via: string;
                enabledByUs: boolean;
              };
              expect(parsed.via).toBe('maintenance');
              expect(parsed.enabledByUs).toBe(true);
              sawJournalDuringDump = true;
            }
            return d.runner.run(instanceDir, args);
          },
          async runToFile(cwd: string, args: string[], outFile: string) {
            await writeFile(outFile, (await this.run(cwd, args)).stdout);
          },
        },
      };

      await instanceBackup(watching, 'website1');

      expect(sawJournalDuringDump).toBe(true);
      await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('keeps a quiesce journal on the stop path during the dump and removes it afterwards', async () => {
      let sawJournalDuringDump = false;
      const { d } = await lifecycleDeps((args) => {
        if (args.join(' ') === STATUS) throw new Error('service "backend" is not running');
        return undefined;
      });
      await installWebsite1(d);
      const journalPath = instancePaths('website1', root).quiesceJournalPath;
      const watching: ActionDeps = {
        ...d,
        runner: {
          async run(instanceDir, args) {
            if (args.join(' ').includes('mysqldump')) {
              const parsed = JSON.parse(await readFile(journalPath, 'utf8')) as { via: string };
              expect(parsed.via).toBe('stop');
              sawJournalDuringDump = true;
            }
            return d.runner.run(instanceDir, args);
          },
          async runToFile(cwd: string, args: string[], outFile: string) {
            await writeFile(outFile, (await this.run(cwd, args)).stdout);
          },
        },
      };

      await instanceBackup(watching, 'website1');

      expect(sawJournalDuringDump).toBe(true);
      await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('leaves the quiesce journal when resume fails', async () => {
      let breakDisable = false;
      const { d } = await lifecycleDeps((args) => {
        const joined = args.join(' ');
        if (joined === STATUS) return backendAnswers('disabled')(args);
        if (breakDisable && joined === DISABLE) throw new Error('backend crashed');
        return undefined;
      });
      await installWebsite1(d);
      breakDisable = true;

      await expect(instanceBackup(d, 'website1')).rejects.toThrow(/could not be fully resumed/);

      const raw = await readFile(instancePaths('website1', root).quiesceJournalPath, 'utf8');
      const journal = JSON.parse(raw) as { via: string; enabledByUs: boolean };
      expect(journal.via).toBe('maintenance');
      expect(journal.enabledByUs).toBe(true);
    });

    it('undoes a leftover maintenance journal at the start of the next backup before a new quiesce', async () => {
      const { d, runner } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      const journalPath = instancePaths('website1', root).quiesceJournalPath;
      await writeFile(
        journalPath,
        JSON.stringify({
          kind: 'backup',
          via: 'maintenance',
          enabledByUs: true,
          startedAt: '2026-11-11T10:00:00.000Z',
        }) + '\n',
      );
      const from = runner.calls.length;

      await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      const firstDisable = calls.indexOf(DISABLE);
      const firstEnable = calls.indexOf(ENABLE);
      expect(firstDisable).toBeGreaterThanOrEqual(0);
      expect(firstEnable).toBeGreaterThan(firstDisable);
      expect(calls.indexOf('start worker scheduler')).toBeGreaterThanOrEqual(0);
      await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('undoes a leftover stop journal by starting backend, worker and scheduler', async () => {
      const { d, runner } = await lifecycleDeps(backendAnswers('disabled'));
      await installWebsite1(d);
      await writeFile(
        instancePaths('website1', root).quiesceJournalPath,
        JSON.stringify({
          kind: 'backup',
          via: 'stop',
          enabledByUs: false,
          startedAt: '2026-11-11T10:00:00.000Z',
        }) + '\n',
      );
      const from = runner.calls.length;

      await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      expect(calls.indexOf('start backend worker scheduler')).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf('start backend worker scheduler')).toBeLessThan(calls.indexOf(ENABLE));
    });

    it('treats non-JSON and unknown-option probe failures as unreachable (stop path)', async () => {
      const { d, runner } = await lifecycleDeps((args) =>
        args.join(' ') === STATUS
          ? { stdout: '', stderr: 'The "--format" option does not exist.\n' }
          : undefined,
      );
      await installWebsite1(d);
      const from = runner.calls.length;

      await instanceBackup(d, 'website1');

      const calls = callsSince(runner, from);
      expect(calls).toContain('stop backend worker scheduler');
      expect(calls).not.toContain(ENABLE);
    });
  });

  it('refuses to write an incomplete backup when the host cannot archive volumes', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const noArchive: ActionDeps = { ...d, archiveVolume: undefined };

    await expect(instanceBackup(noArchive, 'website1')).rejects.toThrow(/cannot archive Docker volumes/);
    expect(await readdir(instancePaths('website1', root).backupsDir).catch(() => [])).toEqual([]);
  });

  describe('tpfwb-manager instance backup (the command itself)', () => {
    /** Runs the real command definition in-process with the test's own deps. */
    async function runBackupCommand(
      deps: (root: string) => Promise<ActionDeps>,
      ...args: string[]
    ): Promise<{ stdout: string; stderr: string; exitCode: typeof process.exitCode }> {
      const logs: string[] = [];
      const errors: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
      const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.join(' ')));
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.option('--root <dir>', 'TPF Workbench root directory', root);
        registerInstance(program, {
          deps,
          fail: (err) => {
            throw err;
          },
        });
        await program.parseAsync(['node', 'tpfwb-manager', 'instance', 'backup', 'website1', ...args]);
        return { stdout: logs.join('\n'), stderr: errors.join('\n'), exitCode: process.exitCode };
      } finally {
        process.exitCode = previousExitCode;
        log.mockRestore();
        error.mockRestore();
      }
    }

    /** What the web GUI leaves in its operation journal while it works on an instance. */
    async function journalRunningOperation(kind: string, instanceId: string, file = 'op-1.json'): Promise<void> {
      await mkdir(operationsDir(root), { recursive: true });
      await writeFile(
        path.join(operationsDir(root), file),
        JSON.stringify({ id: file, kind, instanceId, phase: 'migrate', status: 'running', startedAt: '2026-06-05T09:00:00.000Z' }),
        'utf8',
      );
    }

    it('refuses while an operation is running on the same instance — before any work (exit code 1)', async () => {
      await journalRunningOperation('instance_update', 'website1');
      const deps = vi.fn(() => Promise.reject(new Error('the guard must stop the command before the deps are built')));

      const res = await runBackupCommand(deps);

      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('Refusing to back up "website1": operations are running on this instance.');
      expect(res.stderr).toContain('instance_update');
      expect(res.stderr).toContain('--force');
      expect(deps).not.toHaveBeenCalled();
    });

    it('is not blocked by an operation on ANOTHER instance, and --force overrides a stale entry', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await journalRunningOperation('instance_update', 'website2');

      const other = await runBackupCommand(async () => d);
      expect(other.exitCode).toBeUndefined();
      expect(other.stdout).toMatch(/Backup backup-\d{8}-website1-\d{3} -> /);
      expect(other.stdout).toContain('Mode: maintenance');

      await journalRunningOperation('instance_backup', 'website1', 'op-2.json');
      const forced = await runBackupCommand(async () => d, '--force');
      expect(forced.exitCode).toBeUndefined();
      expect(forced.stdout).toMatch(/Backup backup-\d{8}-website1-\d{3} -> /);
    });

    it('--online takes a backup without maintenance mode and prints the mode it used', async () => {
      const { d, runner } = await lifecycleDeps();
      await installWebsite1(d);
      const from = runner.calls.length;

      const res = await runBackupCommand(async () => d, '--online');

      expect(res.stdout).toContain('Mode: online');
      const calls = runner.calls.slice(from).map((c) => c.args.join(' '));
      expect(calls.some((c) => c.startsWith('stop') || c.includes('tpfwb:maintenance'))).toBe(false);
    });
  });

  it('two same-day backups get distinct ids and never overwrite each other (regression)', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    // deps.now is frozen, so both backups land on the same calendar day.
    const first = await instanceBackup(d, 'website1');
    const second = await instanceBackup(d, 'website1');

    expect(first.backupId).not.toBe(second.backupId);
    expect(first.backupId.endsWith('-001')).toBe(true);
    expect(second.backupId.endsWith('-002')).toBe(true);
    // The first backup is still intact (its manifest still describes itself).
    const firstManifest = JSON.parse(
      await readFile(path.join(first.backupDir, 'backup-manifest.json'), 'utf8'),
    ) as { backupId: string };
    expect(firstManifest.backupId).toBe(first.backupId);
  });

  it('tags backups with their origin (manual default, pre_update/pre_restore/scheduled explicit)', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    const manual = await instanceBackup(d, 'website1');
    expect(manual.manifest.origin).toBe('manual');

    const preUpdate = await instanceBackup(d, 'website1', { origin: 'pre_update' });
    expect(preUpdate.manifest.origin).toBe('pre_update');
    const onDisk = JSON.parse(
      await readFile(path.join(preUpdate.backupDir, 'backup-manifest.json'), 'utf8'),
    ) as { origin: string };
    expect(onDisk.origin).toBe('pre_update');
  });

  describe('scheduled backups + GFS retention', () => {
    const policy = (overrides: Partial<BackupSchedulePolicy> = {}): BackupSchedulePolicy => ({
      enabled: true,
      time: '02:00',
      retention: { daily: 7, weekly: 5, monthly: 12, maxAgeDays: 365 },
      ...overrides,
    });

    /** Drops a synthetic backup dir with a self-consistent manifest on disk. */
    async function seedBackupDir(
      instanceId: string,
      createdAtLocalIso: string,
      origin: string,
      seqNo: number,
    ): Promise<string> {
      const at = new Date(createdAtLocalIso);
      const p = (n: number) => String(n).padStart(2, '0');
      const yyyymmdd = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}`;
      const backupId = `backup-${yyyymmdd}-${instanceId}-${String(seqNo).padStart(3, '0')}`;
      const dir = path.join(instancePaths(instanceId, root).backupsDir, backupId);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'backup-manifest.json'),
        JSON.stringify({
          backupManifestVersion: 1,
          backupId,
          instanceId,
          createdAt: createdAtLocalIso,
          mode: 'online',
          origin,
          tpfwbVersion: '0.1.0',
          migrationVersion: 'V1',
          plugins: [],
          includedAreas: ['database'],
          files: [{ path: 'database.sql', sha256: `sha256:${'a'.repeat(64)}`, bytes: 1000 }],
        }),
      );
      return backupId;
    }

    it('schedule set persists the policy on the manifest and get reports the next run', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);

      const status = await instanceBackupScheduleSet(d, 'website1', policy(), new Date(2026, 5, 5, 9, 0));
      expect(status.policy?.enabled).toBe(true);
      expect(status.nextRunAt).not.toBeNull();

      // Survives a re-read through the validated store (schema accepts it).
      const manifest = await new ManifestStore('website1', root).read();
      expect(manifest.backupSchedule?.time).toBe('02:00');
      expect(manifest.backupSchedule?.retention.monthly).toBe(12);
    });

    it('schedule set refuses an invalid policy (no partial writes)', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await expect(instanceBackupScheduleSet(d, 'website1', policy({ time: '25:00' }))).rejects.toThrow(/Invalid backup schedule/);
      const manifest = await new ManifestStore('website1', root).read();
      expect(manifest.backupSchedule).toBeUndefined();
    });

    it('run-scheduled-backups takes a due backup once, tags it scheduled, and never double-runs (guard)', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await instanceBackupScheduleSet(d, 'website1', policy());

      const now = new Date(2026, 5, 5, 12, 0); // matches deps.now's calendar day
      const first = await serverRunScheduledBackups(d, { now });
      expect(first.entries).toHaveLength(1);
      expect(first.entries[0]!.action).toBe('backup_taken');
      const backupId = first.entries[0]!.backupId!;
      const backupDir = path.join(instancePaths('website1', root).backupsDir, backupId);
      const manifest = JSON.parse(await readFile(path.join(backupDir, 'backup-manifest.json'), 'utf8')) as { origin: string };
      expect(manifest.origin).toBe('scheduled');

      // Same tick again (web loop + cron overlap): the occurrence is covered.
      const second = await serverRunScheduledBackups(d, { now });
      expect(second.entries[0]!.action).toBe('skipped_not_due');

      // Next day: due again.
      const third = await serverRunScheduledBackups(d, { now: new Date(2026, 5, 6, 12, 0) });
      expect(third.entries[0]!.action).toBe('backup_taken');
      expect(third.entries[0]!.backupId).not.toBe(backupId);
    });

    it('skips (and records) the run when free disk is below the safety margin', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await instanceBackupScheduleSet(d, 'website1', policy());
      d.resourceFacts = async () => ({
        requiredPortsFree: [],
        diskBytesFree: 10 * 1024 * 1024, // 10 MiB << 512 MiB floor
        memoryBytesTotal: 16 * 1024 * 1024 * 1024,
        cpuCount: 8,
        dockerAvailable: true,
        dockerComposeAvailable: true,
      });

      const now = new Date(2026, 5, 5, 12, 0);
      const res = await serverRunScheduledBackups(d, { now });
      expect(res.entries[0]!.action).toBe('skipped_low_disk');
      // No backup directory was created.
      const names = await readdir(instancePaths('website1', root).backupsDir).catch(() => []);
      expect(names).toHaveLength(0);
      // The occurrence is marked covered (no retry storm) and surfaced in status.
      const again = await serverRunScheduledBackups(d, { now: new Date(2026, 5, 5, 12, 5) });
      expect(again.entries[0]!.action).toBe('skipped_not_due');
      const status = await instanceBackupScheduleGet(d, 'website1', now);
      expect(status.lastResult).toBe('skipped_low_disk');
    });

    it('instances without an enabled schedule are left alone', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      const res = await serverRunScheduledBackups(d, { now: new Date(2026, 5, 5, 12, 0) });
      expect(res.entries).toHaveLength(0);
      await instanceBackupScheduleSet(d, 'website1', policy({ enabled: false }));
      const res2 = await serverRunScheduledBackups(d, { now: new Date(2026, 5, 5, 12, 0) });
      expect(res2.entries).toHaveLength(0);
    });

    it('prune deletes exactly the planned scheduled backups and never touches manual/safety/foreign dirs', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await instanceBackupScheduleSet(d, 'website1', policy({ retention: { daily: 2, weekly: 0, monthly: 0, maxAgeDays: 365 } }));

      const now = new Date(2026, 5, 12, 12, 0);
      const keepA = await seedBackupDir('website1', '2026-06-12T02:00:00', 'scheduled', 1);
      const keepB = await seedBackupDir('website1', '2026-06-11T02:00:00', 'scheduled', 1);
      const dropC = await seedBackupDir('website1', '2026-06-10T02:00:00', 'scheduled', 1);
      const manualOld = await seedBackupDir('website1', '2026-01-05T08:00:00', 'manual', 1);
      const preUpdate = await seedBackupDir('website1', '2026-06-01T08:00:00', 'pre_update', 2);
      // Foreign / corrupt content that must never be deleted:
      const backupsDir = instancePaths('website1', root).backupsDir;
      await mkdir(path.join(backupsDir, 'random-folder'), { recursive: true });
      const renamed = path.join(backupsDir, 'backup-20260301-website1-099');
      await mkdir(renamed, { recursive: true });
      await writeFile(
        path.join(renamed, 'backup-manifest.json'),
        JSON.stringify({ backupId: 'backup-20260301-website1-001', instanceId: 'website1', createdAt: '2026-03-01T02:00:00', origin: 'scheduled', files: [] }),
      );

      // Dry run deletes nothing.
      const dry = await instanceBackupPrune(d, 'website1', { dryRun: true, now });
      expect(dry.deleted).toHaveLength(0);
      expect((await readdir(backupsDir)).length).toBe(7);
      expect(dry.plan.prune.map((p) => p.backupId)).toEqual([dropC]);

      // Real prune deletes exactly the planned set.
      const res = await instanceBackupPrune(d, 'website1', { now });
      expect(res.deleted).toEqual([dropC]);
      const remaining = await readdir(backupsDir);
      expect(remaining).toContain(keepA);
      expect(remaining).toContain(keepB);
      expect(remaining).toContain(manualOld);
      expect(remaining).toContain(preUpdate);
      expect(remaining).toContain('random-folder');
      expect(remaining).toContain('backup-20260301-website1-099');
      expect(remaining).not.toContain(dropC);
      // The mismatched dir was reported as skipped, not deleted.
      expect(res.skipped.some((s) => s.name === 'backup-20260301-website1-099')).toBe(true);
    });

    it('scheduled runs prune old nightly backups automatically (end to end, offline)', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await instanceBackupScheduleSet(d, 'website1', policy({ retention: { daily: 3, weekly: 0, monthly: 0, maxAgeDays: 365 } }));

      // Seed a week of old nightlies (June 1..5).
      for (let day = 1; day <= 5; day++) {
        await seedBackupDir('website1', `2026-06-0${day}T02:00:00`, 'scheduled', 1);
      }
      // deps.now() pins createdAt to 2026-06-05, so use a matching "now".
      const res = await serverRunScheduledBackups(d, { now: new Date(2026, 5, 5, 12, 0) });
      expect(res.entries[0]!.action).toBe('backup_taken');
      // Retention daily=3 keeps the 3 newest distinct days (Jun 5 incl. the new
      // backup, Jun 4, Jun 3) and prunes Jun 1 + Jun 2.
      expect(res.entries[0]!.prunedCount).toBe(2);
      const remaining = await readdir(instancePaths('website1', root).backupsDir);
      expect(remaining.some((n) => n.startsWith('backup-20260601'))).toBe(false);
      expect(remaining.some((n) => n.startsWith('backup-20260602'))).toBe(false);
      expect(remaining.some((n) => n.startsWith('backup-20260603'))).toBe(true);
    });
  });

  it('restore validates the just-created backup and returns a same-instance plan', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const backup = await instanceBackup(d, 'website1');

    const res = await instanceRestore(d, 'website1', backup.backupId);
    expect(res.validation.ok).toBe(true);
    expect(res.plan).not.toBeNull();
    expect(res.plan!.mode).toBe('same_instance');
  });

  it('restore refuses a backup id that does not exist', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const res = await instanceRestore(d, 'website1', 'backup-does-not-exist');
    expect(res.validation.ok).toBe(false);
    expect(res.plan).toBeNull();
  });

  it('support-bundle writes redacted files', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const res = await instanceSupportBundle(d, 'website1');
    expect(res.files).toContain('support-bundle.json');
    expect(res.files).toContain('manifest.json');
    const meta = JSON.parse(await readFile(path.join(res.dir, 'support-bundle.json'), 'utf8')) as { redactionApplied: boolean };
    expect(meta.redactionApplied).toBe(true);
  });

  it('remove --mode disable marks the inventory entry disabled', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const res = await instanceRemove(d, 'website1', { mode: 'disable' });
    expect(res.executed).toBe(true);
    const list = await instanceList(d);
    expect(list.find((i) => i.instanceId === 'website1')?.status).toBe('disabled');
  });

  it('enable brings a disabled instance back: up -d + status active again', async () => {
    const { d, runner: lifecycleRunner } = await lifecycleDeps();
    await installWebsite1(d);
    await instanceRemove(d, 'website1', { mode: 'disable' });

    const website1Dir = instancePaths('website1', root).dir;
    const callsBefore = lifecycleRunner.calls.filter((c) => c.cwd === website1Dir).length;

    const res = await instanceEnable(d, 'website1');
    expect(res.executed).toBe(true);
    expect(res.newStatus).toBe('active');

    // It brought the stack back with `up -d` (never `-v`).
    const enableCalls = lifecycleRunner.calls.filter((c) => c.cwd === website1Dir).slice(callsBefore);
    expect(enableCalls.some((c) => c.args.join(' ') === 'up -d')).toBe(true);
    expect(enableCalls.some((c) => c.args.includes('-v') || c.args.includes('--volumes'))).toBe(false);

    // The inventory entry is active again.
    const list = await instanceList(d);
    expect(list.find((i) => i.instanceId === 'website1')?.status).toBe('active');
  });

  it('enable refuses an instance that is already active', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const res = await instanceEnable(d, 'website1');
    expect(res.executed).toBe(false);
    expect(res.errors.join(' ')).toContain('already active');
  });

  it('remove --mode full_delete removes the entry + volumes after typed confirmation', async () => {
    const { d, removedVolumes } = await lifecycleDeps();
    await installWebsite1(d);

    const blocked = await instanceRemove(d, 'website1', { mode: 'full_delete', deleteVolumes: true });
    expect(blocked.executed).toBe(false);

    const ok = await instanceRemove(d, 'website1', {
      mode: 'full_delete',
      deleteVolumes: true,
      confirm: 'delete website1',
    });
    expect(ok.executed).toBe(true);
    expect(removedVolumes).toContain('tpfwb_website1_mysql_data');
    const list = await instanceList(d);
    expect(list.find((i) => i.instanceId === 'website1')).toBeUndefined();
  });

  it('server purge tears down every instance, the proxy, and the manager state — keeping backups and the audit log', async () => {
    const { d, removedVolumes } = await lifecycleDeps();
    await installWebsite1(d);
    await instanceBackup(d, 'website1');
    // Manager state a purge must reset (so the next start is a true first run).
    const managerDir = path.join(root, 'manager');
    await mkdir(path.join(managerDir, 'operations'), { recursive: true });
    await writeFile(path.join(managerDir, 'operators.json'), '{"version":1,"operators":[]}');
    await writeFile(path.join(managerDir, 'audit.jsonl'), '{"action":"instance_create"}\n');

    // Without the typed confirmation nothing happens.
    const blocked = await serverPurge(d, {});
    expect(blocked.ok).toBe(false);
    expect(blocked.instancesRemoved).toEqual([]);
    expect(await instanceList(d)).toHaveLength(1);

    const res = await serverPurge(d, { confirm: 'purge tpfwb' });
    expect(res.ok).toBe(true);
    expect(res.instancesRemoved).toEqual(['website1']);
    expect(removedVolumes).toContain('tpfwb_website1_mysql_data');
    // Inventory is gone: the server reports "not initialized" again.
    await expect(instanceList(d)).rejects.toThrow(/tpfwb\.server\.json/);
    // Backups and the audit log survive; operators + journal are reset.
    await expect(readFile(path.join(managerDir, 'audit.jsonl'), 'utf8')).resolves.toContain('instance_create');
    await expect(readFile(path.join(managerDir, 'operators.json'), 'utf8')).rejects.toThrow();
    expect(res.keptPaths.some((p) => p.includes('backups'))).toBe(true);
    expect(res.keptPaths).toContain(path.join(managerDir, 'audit.jsonl'));

    // Regression: the retained backup folders must NOT block the next
    // bootstrap as "partial or foreign install" — a purged server can be
    // re-initialized immediately.
    await expect(serverInit(d, { serverId: 's2', mode: 'production', letsencryptEmail: 'ops@example.ch' })).resolves.toBeTruthy();
    expect(await instanceList(d)).toHaveLength(0);
  });

  it('clone produces an isolated plan that pins the source versions', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    const res = await instanceClone(d, 'website1', 'website1-staging', { targetDomain: 'website1-staging.example.ch' });
    expect(res.plan.targetInstanceId).toBe('website1-staging');
    expect(res.plan.generateNewSecrets).toBe(true);
    expect(res.plan.steps.length).toBeGreaterThan(0);
    expect(formatSteps('Clone:', res.plan.steps)).toContain('Clone:');
  });

  it('clones a LOCAL instance by port alone — no domain required', async () => {
    // Regression: the clone path demanded a target domain even for local
    // (port-published) instances, so port clones could never run.
    const { d, copied } = await lifecycleDeps();
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    const res = await instanceClone(d, 'localtest', 'localtest-copy', { targetLocalPort: 9124, apply: true });
    expect(res.executed).toBe(true);
    expect(res.plan.targetDomain).toBe('localhost:9124');
    expect(copied.some((c) => c.to === 'tpfwb_localtest-copy_assets')).toBe(true);

    // The clone publishes ITS port, not the source's.
    const compose = await readFile(instancePaths('localtest-copy', root).composePath, 'utf8');
    expect(compose).toContain('127.0.0.1:9124:3000');
    expect(compose).not.toContain('127.0.0.1:9123:3000');
  });

  it('carries the source admin password (the "admin sector") into the clone', async () => {
    // Regression: a clone copies the source DATABASE (admin user + hash come
    // along) but generates its own fresh secrets, so it had NO admin_password
    // file — leaving the operator unable to retrieve the (valid) cloned admin
    // login. The source's plaintext password must be copied so
    // `instance admin-password <clone>` keeps working.
    const { d } = await lifecycleDeps();
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    // The source has a persisted admin bootstrap password (as provisioning would write).
    const sourceFile = path.join(instancePaths('localtest', root).secretsDir, 'admin_password');
    await writeFile(sourceFile, 'source-admin-secret\n');

    const res = await instanceClone(d, 'localtest', 'localtest-copy', { targetLocalPort: 9124, apply: true });
    expect(res.executed).toBe(true);

    const cloneFile = path.join(instancePaths('localtest-copy', root).secretsDir, 'admin_password');
    expect((await readFile(cloneFile, 'utf8')).trim()).toBe('source-admin-secret');
    // Reported among the clone's written secrets.
    expect(res.secretsWritten?.some((p) => p.replace(/\\/g, '/').endsWith('secrets/admin_password'))).toBe(true);
  });

  it('does not write an admin_password to the clone when the source has none', async () => {
    // Operator-supplied passwords are never persisted; the clone must not invent
    // a file (there is nothing valid to retrieve).
    const { d } = await lifecycleDeps();
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    const res = await instanceClone(d, 'localtest', 'localtest-copy', { targetLocalPort: 9124, apply: true });
    expect(res.executed).toBe(true);

    const cloneFile = path.join(instancePaths('localtest-copy', root).secretsDir, 'admin_password');
    await expect(readFile(cloneFile, 'utf8')).rejects.toThrow();
  });

  it('reads recent container logs for a service and redacts secrets', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    // Swap in a runner that returns a log line carrying a secret-looking value.
    const logRunner = new RecordingComposeRunner((args) =>
      args[0] === 'logs'
        ? {
            stdout:
              'backend-1  | DATABASE_URL=mysql://app:supersecret@mysql:3306/db\nbackend-1  | [OK] ready\n',
            stderr: '',
          }
        : { stdout: '', stderr: '' },
    );
    d.runner = logRunner;

    const res = await instanceLogs(d, 'website1', { service: 'backend', tail: 50 });
    expect(res.service).toBe('backend');
    expect(res.tail).toBe(50);
    // Targeted the right service with the requested tail.
    expect(logRunner.calls[0]?.args).toEqual(['logs', '--no-color', '--tail=50', 'backend']);
    // Secrets never leave the server: the embedded DB password is redacted.
    expect(res.text).not.toContain('supersecret');
    expect(res.text).toContain('[OK] ready');
  });

  it('rejects an unknown log service and clamps the tail to the allowed range', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    await expect(instanceLogs(d, 'website1', { service: 'bogus' as never })).rejects.toThrow(/Unknown service/);

    const logRunner = new RecordingComposeRunner(() => ({ stdout: 'line\n', stderr: '' }));
    d.runner = logRunner;
    const res = await instanceLogs(d, 'website1', { service: 'frontend', tail: 99999 });
    expect(res.tail).toBe(2000);
    expect(logRunner.calls[0]?.args).toEqual(['logs', '--no-color', '--tail=2000', 'frontend']);
  });

  it('explains the mailpit log "no such service" as the local-only test mailbox, pointing at the SMTP relay', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    // Production instances have no mailpit service: compose fails with "no such
    // service: mailpit". The reader must translate that into a clear, actionable
    // message instead of leaking the raw compose error.
    d.runner = new RecordingComposeRunner(() => {
      throw new Error('no configuration file provided: no such service: mailpit');
    });

    const res = await instanceLogs(d, 'website1', { service: 'mailpit' });
    expect(res.text).toMatch(/no "mailpit" service/i);
    expect(res.text).toMatch(/local-mode/i);
    // It guides the operator to the real fix (set an SMTP DSN), not mailpit logs.
    expect(res.text).toMatch(/smtp:\/\/smtp\.unibe\.ch:25/);
    // The raw compose noise is not surfaced.
    expect(res.text).not.toMatch(/no configuration file provided/i);
  });

  it('translates a generic "no such service" log failure for any service', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    d.runner = new RecordingComposeRunner(() => {
      throw new Error('no such service: redis');
    });

    const res = await instanceLogs(d, 'website1', { service: 'redis' });
    expect(res.text).toMatch(/no "redis" service/i);
  });

  it('clone retries the database import when MySQL drops the first connection', async () => {
    // Regression: MySQL's first-boot temp-init server can answer the readiness
    // probe and then restart, so the first import dies mid-stream (ERROR 2002 /
    // broken stdin pipe). The dump is idempotent — the import must retry after
    // re-confirming readiness instead of failing (or crashing) the operation.
    const { d } = await lifecycleDeps();
    let importAttempts = 0;
    d.importDatabase = async () => {
      importAttempts++;
      if (importAttempts === 1) throw new Error('Database import exited with code 1.');
    };
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    const res = await instanceClone(d, 'localtest', 'localtest-copy', { targetLocalPort: 9124, apply: true });
    expect(res.executed).toBe(true);
    expect(importAttempts).toBe(2);
  });

  it('clone fails (not crashes) when the database import never succeeds', async () => {
    const { d } = await lifecycleDeps();
    d.importDatabase = async () => {
      throw new Error('Database import exited with code 1.');
    };
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    await expect(instanceClone(d, 'localtest', 'localtest-copy', { targetLocalPort: 9124, apply: true })).rejects.toThrow(
      /import failed after 3 attempts/i,
    );
  });

  it('refuses mode-mismatched clone addresses (local without port, production without domain)', async () => {
    const { d } = await lifecycleDeps();
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });
    await instanceInstall(d, {
      instanceId: 'website1',
      displayName: 'Website 1',
      mode: 'production',
      domain: 'website1.example.ch',
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });
    await expect(instanceClone(d, 'localtest', 'localtest-copy', { targetDomain: 'copy.example.ch' })).rejects.toThrow(
      /target local port/i,
    );
    await expect(instanceClone(d, 'website1', 'website1-staging', { targetLocalPort: 9124 })).rejects.toThrow(
      /target domain/i,
    );
  });

  it('set-address moves a production instance to a new domain and restarts it', async () => {
    const { d, runner: lifecycleRunner } = await lifecycleDeps();
    await installWebsite1(d);

    const res = await instanceSetAddress(d, 'website1', { domain: 'renamed.example.ch' });
    expect(res.changed).toBe(true);
    expect(res.previousDomain).toBe('website1.example.ch');
    expect(res.publicUrl).toBe('https://renamed.example.ch');
    expect(res.restarted).toBe(true);

    // Manifest, compose routing (frontend + mercure) and inventory all moved.
    const manifest = await new ManifestStore('website1', root).read();
    expect(manifest.domain).toBe('renamed.example.ch');
    const compose = await readFile(instancePaths('website1', root).composePath, 'utf8');
    expect(compose).toContain('Host(`renamed.example.ch`)');
    expect(compose).not.toContain('Host(`website1.example.ch`)');
    const inv = JSON.parse(await readFile(serverInventoryPath(root), 'utf8')) as {
      instances: { instanceId: string; domain: string }[];
    };
    expect(inv.instances.find((i) => i.instanceId === 'website1')?.domain).toBe('renamed.example.ch');
    // The containers were recreated to pick up the new routing; the calls
    // after the `up` are the best-effort plugin-state probe on the fresh
    // containers (recreates drop composer-installed plugins).
    const upIdx = lifecycleRunner.calls.findLastIndex((c) => c.args[0] === 'up');
    expect(lifecycleRunner.calls[upIdx]?.args).toEqual(['up', '-d']);
    for (const call of lifecycleRunner.calls.slice(upIdx + 1)) {
      expect(call.args.slice(0, 3)).toEqual(['exec', '-T', 'backend']);
    }

    // The version lock is untouched — an address change never bumps code.
    const lock = await new LockStore('website1', root).read();
    expect(lock.core.version).toBe('0.1.0');
  });

  it('set-address re-publishes a local instance on a new port and allows a same-port re-apply', async () => {
    const { d } = await lifecycleDeps();
    await serverInit(d, { serverId: 's1', mode: 'local' });
    await instanceInstall(d, {
      instanceId: 'localtest',
      displayName: 'Local Test',
      mode: 'local',
      localPort: 9123,
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });

    const res = await instanceSetAddress(d, 'localtest', { localPort: 9200 });
    expect(res.changed).toBe(true);
    expect(res.domain).toBe('localhost:9200');
    const compose = await readFile(instancePaths('localtest', root).composePath, 'utf8');
    expect(compose).toContain('127.0.0.1:9200:3000');

    // Re-applying the SAME address is a supported repair path (regenerates
    // config from the lock + restarts) and reports changed: false.
    const again = await instanceSetAddress(d, 'localtest', { localPort: 9200 });
    expect(again.changed).toBe(false);
    expect(again.restarted).toBe(true);
  });

  it('set-address refuses a domain already used by another instance', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);
    await instanceInstall(d, {
      instanceId: 'website2',
      displayName: 'Website 2',
      mode: 'production',
      domain: 'website2.example.ch',
      registryUrl: 'https://humdek-unibe-ch.github.io/tpfwb-registry/',
      version: 'latest',
    });
    await expect(instanceSetAddress(d, 'website2', { domain: 'website1.example.ch' })).rejects.toThrow(
      /already used/i,
    );
  });

  it('rename changes ONLY the display name (id, domain, data, containers untouched)', async () => {
    const { d, runner: lifecycleRunner } = await lifecycleDeps();
    await installWebsite1(d);
    const callsBefore = lifecycleRunner.calls.length;

    const res = await instanceSetName(d, 'website1', { displayName: 'Clinic A (production)' });
    expect(res).toEqual({ changed: true, previousName: 'Website 1', displayName: 'Clinic A (production)' });

    // Manifest display name changed; the immutable id + domain did NOT.
    const manifest = await new ManifestStore('website1', root).read();
    expect(manifest.displayName).toBe('Clinic A (production)');
    expect(manifest.instanceId).toBe('website1');
    expect(manifest.domain).toBe('website1.example.ch');

    // The generated README reflects the new name (kept in sync).
    const readme = await readFile(instancePaths('website1', root).readmePath, 'utf8');
    expect(readme).toContain('Clinic A (production)');
    expect(readme).toContain('`website1`');

    // A rename is metadata only: it must NEVER touch Docker / restart anything.
    expect(lifecycleRunner.calls.length).toBe(callsBefore);
  });

  it('rename trims, re-rename to the same name reports changed:false, empty is rejected', async () => {
    const { d } = await lifecycleDeps();
    await installWebsite1(d);

    const first = await instanceSetName(d, 'website1', { displayName: '  Spaced Name  ' });
    expect(first.displayName).toBe('Spaced Name');
    expect((await new ManifestStore('website1', root).read()).displayName).toBe('Spaced Name');

    const same = await instanceSetName(d, 'website1', { displayName: 'Spaced Name' });
    expect(same.changed).toBe(false);

    await expect(instanceSetName(d, 'website1', { displayName: '   ' })).rejects.toThrow(/display name is required/i);
  });

  it('clone --apply writes fresh secrets that share nothing with the source on disk', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);

    // Give the source a known secret set; the clone must never read or copy it.
    const srcPaths = instancePaths('website1', root);
    await writeInstanceSecrets(srcPaths.secretsDir, generateInstanceSecrets({ jwtModulusLength: 2048 }));
    const srcEnv = parseEnv(await readFile(path.join(srcPaths.secretsDir, 'secrets.env'), 'utf8'));

    const res = await instanceClone(d, 'website1', 'website1-staging', {
      targetDomain: 'website1-staging.example.ch',
      apply: true,
    });
    expect(res.secretsWritten?.some((p) => p.replace(/\\/g, '/').endsWith('secrets/secrets.env'))).toBe(true);

    const tgtPaths = instancePaths('website1-staging', root);
    const tgtEnv = parseEnv(await readFile(path.join(tgtPaths.secretsDir, 'secrets.env'), 'utf8'));
    for (const key of ['APP_SECRET', 'MYSQL_PASSWORD', 'REDIS_PASSWORD', 'MERCURE_JWT_SECRET', 'JWT_PASSPHRASE']) {
      expect(tgtEnv[key]).toBeTruthy();
      expect(tgtEnv[key]).not.toBe(srcEnv[key]);
    }
  });

  it('restore --apply preserves same-instance secrets but regenerates for restore_as_clone', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);

    const paths = instancePaths('website1', root);
    await writeInstanceSecrets(paths.secretsDir, generateInstanceSecrets({ jwtModulusLength: 2048 }));
    const before = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
    const backup = await instanceBackup(d, 'website1');

    const same = await instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true });
    expect(same.secretsRegenerated).toBe(false);
    const afterSame = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
    expect(afterSame.APP_SECRET).toBe(before.APP_SECRET);

    const asClone = await instanceRestore(d, 'website1', backup.backupId, {
      mode: 'restore_as_clone',
      newDomain: 'website1-dr.example.ch',
      disasterRecoveryImport: true,
      apply: true,
    });
    expect(asClone.secretsRegenerated).toBe(true);
    const afterClone = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
    expect(afterClone.APP_SECRET).not.toBe(before.APP_SECRET);
  });

  it('restore --apply executes: stop (no -v), DB import, volume extract, health', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);
    const backup = await instanceBackup(d, 'website1');

    const res = await instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true });
    expect(res.executed).toBe(true);
    expect(res.health?.overall).toBe('healthy');
    // same-version restore restores the point-in-time compose -> no forward migration
    expect(res.migrated).toBe(false);

    // The database dump was imported and every persistent volume restored.
    expect(base.imported).toContain('database.sql');
    expect(base.extracted.map((e) => e.volumeName)).toEqual(
      expect.arrayContaining([
        'tpfwb_website1_plugin_artifacts',
        'tpfwb_website1_plugin_artifacts_public',
        'tpfwb_website1_form_files',
        'tpfwb_website1_assets',
      ]),
    );
    // Restore quiesces with `stop` and never tears volumes down with `-v`.
    const website1Dir = instancePaths('website1', root).dir;
    const restoreCalls = base.runner.calls.filter((c) => c.cwd === website1Dir);
    expect(restoreCalls.some((c) => c.args[0] === 'stop')).toBe(true);
    expect(restoreCalls.some((c) => c.args.includes('-v') || c.args.includes('--volumes'))).toBe(false);
  });

  it('restore --apply re-mounts plugins from the restored snapshot (no half-restored state)', async () => {
    // Regression: a restore of a backup that had plugins used to leave the
    // instance half-restored — the DB lists the plugins as installed and the
    // plugin volumes are repopulated, but the freshly recreated Symfony
    // containers start WITHOUT the composer bundles, so the host reported
    // "plugin could not be mounted / runtime import failed". The restore must
    // re-extract the composer-state snapshot (restored onto the plugin volume)
    // into backend/worker/scheduler and restart them, exactly like an
    // address/mailer/env recreate.
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);
    const backup = await instanceBackup(d, 'website1');

    const website1Dir = instancePaths('website1', root).dir;
    // After recreate the backend's marker file is gone (fresh writable layer)
    // but the snapshot tar was restored onto the plugin volume.
    const remountRunner = new RecordingComposeRunner((args: string[]): ComposeResult => {
      const joined = args.join(' ');
      if (joined.includes('mysqldump')) return { stdout: '-- dump\n', stderr: '' };
      if (joined.includes('test -f') && joined.includes('tpfwb.plugins.lock.json')) {
        return { stdout: 'no\n', stderr: '' };
      }
      if (joined.includes('test -f') && joined.includes('composer-state-')) {
        return { stdout: 'yes\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    d.runner = remountRunner;

    const res = await instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true });
    expect(res.executed).toBe(true);
    expect(res.pluginsRemounted).toBe(true);

    const calls = remountRunner.calls.filter((c) => c.cwd === website1Dir);
    const extractCalls = calls.filter(
      (c) => c.args.join(' ').includes('tar -xf') && c.args.join(' ').includes('composer-state-'),
    );
    expect(extractCalls.some((c) => c.args.includes('backend'))).toBe(true);
    expect(extractCalls.some((c) => c.args.includes('worker'))).toBe(true);
    expect(extractCalls.some((c) => c.args.includes('scheduler'))).toBe(true);
    expect(calls.some((c) => c.args[0] === 'restart' && c.args.includes('backend'))).toBe(true);
  });

  it('restore --apply refuses a corrupted backup BEFORE the stack is touched (integrity gate)', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);
    const backup = await instanceBackup(d, 'website1');

    // Tamper with the dump after the manifest hashes were recorded.
    await writeFile(path.join(backup.backupDir, 'database.sql'), '-- tampered bytes --');

    const website1Dir = instancePaths('website1', root).dir;
    const callsBefore = base.runner.calls.filter((c) => c.cwd === website1Dir).length;

    const res = await instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true });
    expect(res.validation.ok).toBe(false);
    expect(res.validation.errors.join(' ')).toContain('Checksum mismatch: database.sql');
    expect(res.plan).toBeNull();
    expect(res.executed).toBeUndefined();

    // The running stack was never quiesced, nothing was imported or extracted.
    const callsDuringRestore = base.runner.calls.filter((c) => c.cwd === website1Dir).slice(callsBefore);
    expect(callsDuringRestore.some((c) => c.args[0] === 'stop')).toBe(false);
    expect(base.imported).toHaveLength(0);
    expect(base.extracted).toHaveLength(0);
  });

  it('restore --apply that dies on the DB import leaves the instance recoverable and a retry succeeds', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);
    const backup = await instanceBackup(d, 'website1');

    // Make the instance state distinguishable from the backed-up state, so we
    // can prove the failed attempt never wrote the restored manifest.
    const manifestStore = new ManifestStore('website1', root);
    const current = await manifestStore.read();
    await manifestStore.write({ ...current, displayName: 'Renamed AFTER the backup' });

    // The import fails on every retry attempt of the first restore call.
    let failImports = true;
    d.importDatabase = async (_instanceDir, sqlFile) => {
      if (failImports) throw new Error('server has gone away');
      base.imported.push(path.basename(sqlFile));
    };

    await expect(
      instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true }),
    ).rejects.toThrow(/Database import failed after 3 attempts: server has gone away/);

    // Recoverable: no volume was removed, `-v` was never used, and the
    // manifest/lock were NOT overwritten by the failed attempt.
    expect(base.removedVolumes).toHaveLength(0);
    const website1Dir = instancePaths('website1', root).dir;
    const calls = base.runner.calls.filter((c) => c.cwd === website1Dir);
    expect(calls.some((c) => c.args.includes('-v') || c.args.includes('--volumes'))).toBe(false);
    expect((await manifestStore.read()).displayName).toBe('Renamed AFTER the backup');

    // Once the database answers again, the SAME backup restores cleanly.
    failImports = false;
    const retry = await instanceRestore(d, 'website1', backup.backupId, { mode: 'same_instance', apply: true });
    expect(retry.executed).toBe(true);
    expect(retry.health?.overall).toBe('healthy');
    expect(base.imported).toContain('database.sql');
    // The successful retry applied the point-in-time manifest from the backup.
    expect((await manifestStore.read()).displayName).toBe('Website 1');
  });

  it('clone --apply copies the source into an isolated target and leaves the source untouched', async () => {
    const base = await lifecycleDeps();
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);

    const sourceDir = instancePaths('website1', root).dir;
    const sourceCallsBefore = base.runner.calls.filter((c) => c.cwd === sourceDir).length;

    const res = await instanceClone(d, 'website1', 'website1-staging', {
      targetDomain: 'website1-staging.example.ch',
      apply: true,
    });
    expect(res.executed).toBe(true);
    expect(res.health?.overall).toBe('healthy');

    // The clone is registered in the inventory and pins the source's versions.
    const list = await instanceList(d);
    expect(list.find((i) => i.instanceId === 'website1-staging')?.status).toBe('active');
    const sourceLock = await new LockStore('website1', root).read();
    const cloneLock = await new LockStore('website1-staging', root).read();
    expect(cloneLock.core.version).toBe(sourceLock.core.version);
    expect(cloneLock.core.backendImageDigest).toBe(sourceLock.core.backendImageDigest);

    // Upload volumes (form files + assets) and both plugin volumes were copied.
    expect(base.copied.map((c) => `${c.from}->${c.to}`)).toEqual(
      expect.arrayContaining([
        'tpfwb_website1_plugin_artifacts->tpfwb_website1-staging_plugin_artifacts',
        'tpfwb_website1_plugin_artifacts_public->tpfwb_website1-staging_plugin_artifacts_public',
        'tpfwb_website1_form_files->tpfwb_website1-staging_form_files',
        'tpfwb_website1_assets->tpfwb_website1-staging_assets',
      ]),
    );
    expect(base.imported).toContain('clone-source.sql');

    // The SOURCE was only read (a mysqldump exec); it was never stopped/downed/recreated.
    const sourceCalls = base.runner.calls.filter((c) => c.cwd === sourceDir).slice(sourceCallsBefore);
    expect(sourceCalls.every((c) => c.args[0] === 'exec')).toBe(true);
    expect(sourceCalls.some((c) => ['stop', 'down', 'up'].includes(c.args[0]!))).toBe(false);
  });

  it('clone copies the database before the first volume', async () => {
    // Regression (F809): the source keeps running, so a file uploaded between a
    // volume copy and a later dump was named by the clone's database but missing.
    const order: string[] = [];
    const base = await lifecycleDeps((args) => {
      if (args.join(' ').includes('mysqldump')) order.push('dump');
      return undefined;
    });
    const d: ActionDeps = {
      ...base.d,
      jwtModulusLength: 2048,
      copyVolume: async () => {
        order.push('copy');
      },
    };
    await installWebsite1(d);

    await instanceClone(d, 'website1', 'website1-staging', {
      targetDomain: 'website1-staging.example.ch',
      apply: true,
    });
    expect(order).toEqual(['dump', 'copy', 'copy', 'copy', 'copy']);
  });

  it('a clone that fails while copying leaves no dump behind', async () => {
    const base = await lifecycleDeps();
    const dumpPath = path.join(instancePaths('website1-staging', root).backupsDir, 'clone-source.sql');
    let dumpWasThere = false;
    const d: ActionDeps = {
      ...base.d,
      jwtModulusLength: 2048,
      copyVolume: async () => {
        dumpWasThere = (await readFile(dumpPath, 'utf8')).includes('-- dump');
        throw new Error('copy failed');
      },
    };
    await installWebsite1(d);

    await expect(
      instanceClone(d, 'website1', 'website1-staging', { targetDomain: 'website1-staging.example.ch', apply: true }),
    ).rejects.toThrow('copy failed');
    expect(dumpWasThere).toBe(true);
    await expect(readFile(dumpPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  /** Answers like freshly created containers: no plugin marker, but a snapshot on the plugin volume. */
  const pluginSnapshotAnswers = (args: string[]): ComposeResult | undefined => {
    const joined = args.join(' ');
    if (joined.includes('test -f') && joined.includes('tpfwb.plugins.lock.json')) return { stdout: 'no\n', stderr: '' };
    if (joined.includes('test -f') && joined.includes('composer-state-')) return { stdout: 'yes\n', stderr: '' };
    return undefined;
  };

  it('clone mounts the plugins of its source', async () => {
    // Regression (F808): the clone's database listed plugins its containers did not have.
    const base = await lifecycleDeps(pluginSnapshotAnswers);
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);

    const res = await instanceClone(d, 'website1', 'website1-staging', {
      targetDomain: 'website1-staging.example.ch',
      apply: true,
    });
    expect(res.pluginsRemounted).toBe(true);
    expect(res.pluginsError).toBeUndefined();

    const cloneDir = instancePaths('website1-staging', root).dir;
    const extractCalls = base.runner.calls.filter(
      (c) =>
        c.cwd === cloneDir && c.args.join(' ').includes('tar -xf') && c.args.join(' ').includes('composer-state-'),
    );
    for (const service of ['backend', 'worker', 'scheduler']) {
      expect(extractCalls.some((c) => c.args.includes(service))).toBe(true);
    }
  });

  it('a failed plugin mount is reported, not hidden', async () => {
    const base = await lifecycleDeps((args) => {
      if (args.join(' ').includes('tar -xf')) throw new Error('no space left');
      return pluginSnapshotAnswers(args);
    });
    const d: ActionDeps = { ...base.d, jwtModulusLength: 2048 };
    await installWebsite1(d);

    const res = await instanceClone(d, 'website1', 'website1-staging', {
      targetDomain: 'website1-staging.example.ch',
      apply: true,
    });
    expect(res.executed).toBe(true);
    expect(res.pluginsRemounted).toBe(false);
    expect(res.pluginsError).toContain('no space left');
  });

  describe('outbound mail (set-mailer / get-mailer)', () => {
    const DSN = 'smtp://mailuser:s3cret-pw@mail.example.org:587';
    const REDACTED = 'smtp://***@mail.example.org:587';

    it('reports "not configured" on a fresh install (Mailpit/image default applies)', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      expect(await instanceGetMailer(d, 'website1')).toEqual({ configured: false });
    });

    it('set-mailer stores the DSN in secrets.env, recreates the stack, and only ever returns it redacted', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      const paths = instancePaths('website1', root);
      const callsBefore = base.runner.calls.filter((c) => c.cwd === paths.dir).length;

      const res = await instanceSetMailer(base.d, 'website1', { dsn: DSN });
      expect(res.configured).toBe(true);
      expect(res.restarted).toBe(true);
      expect(res.redactedDsn).toBe(REDACTED);
      // The credential never leaves through ANY returned field.
      expect(JSON.stringify(res)).not.toContain('s3cret-pw');

      // Raw DSN only in the 0600 secrets.env; the non-secret .env keeps Mailpit.
      const secretEnv = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
      expect(secretEnv.MAILER_DSN).toBe(DSN);
      const dotenv = await readFile(path.join(paths.dir, '.env'), 'utf8');
      expect(dotenv).toContain('MAILER_DSN=smtp://mailpit:1025');
      expect(dotenv).not.toContain('s3cret-pw');

      // The stack was recreated so backend/worker/scheduler pick the DSN up.
      const calls = base.runner.calls.filter((c) => c.cwd === paths.dir).slice(callsBefore);
      expect(calls.some((c) => c.args[0] === 'up')).toBe(true);

      expect(await instanceGetMailer(base.d, 'website1')).toEqual({
        configured: true,
        redactedDsn: REDACTED,
      });
    });

    it('refuses a schemeless DSN and an empty call without touching the secrets', async () => {
      const { d } = await lifecycleDeps();
      await installWebsite1(d);
      await expect(instanceSetMailer(d, 'website1', { dsn: 'mail.example.org:587' })).rejects.toThrow(
        /not a valid mailer DSN/,
      );
      await expect(instanceSetMailer(d, 'website1', {})).rejects.toThrow(/Provide a mailer DSN/);

      const paths = instancePaths('website1', root);
      const secretEnv = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
      expect(secretEnv.MAILER_DSN).toBeUndefined();
      expect(await instanceGetMailer(d, 'website1')).toEqual({ configured: false });
    });

    it('--clear falls back to Mailpit and --no-restart leaves the stack alone', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      await instanceSetMailer(base.d, 'website1', { dsn: DSN });

      const paths = instancePaths('website1', root);
      const callsBefore = base.runner.calls.filter((c) => c.cwd === paths.dir).length;
      const res = await instanceSetMailer(base.d, 'website1', { clear: true, restart: false });
      expect(res).toEqual({ configured: false, restarted: false });

      // The override is gone from secrets.env, so the non-secret Mailpit
      // default (loaded first) applies again.
      const secretEnv = parseEnv(await readFile(path.join(paths.secretsDir, 'secrets.env'), 'utf8'));
      expect(secretEnv.MAILER_DSN).toBeUndefined();
      const dotenv = await readFile(path.join(paths.dir, '.env'), 'utf8');
      expect(dotenv).toContain('MAILER_DSN=smtp://mailpit:1025');

      // --no-restart: not a single compose command ran.
      expect(base.runner.calls.filter((c) => c.cwd === paths.dir).length).toBe(callsBefore);
      expect(await instanceGetMailer(base.d, 'website1')).toEqual({ configured: false });
    });
  });

  describe('environment editor (set-env / get-env)', () => {
    it('persists operator overrides to .env + manifest and recreates the stack', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      const paths = instancePaths('website1', root);
      const callsBefore = base.runner.calls.filter((c) => c.cwd === paths.dir).length;

      const res = await instanceSetEnv(base.d, 'website1', {
        overrides: { JWT_TOKEN_TTL: '7200', MY_FEATURE_FLAG: 'on' },
      });
      expect(res.applied).toBe(2);
      expect(res.restarted).toBe(true);

      // The generated .env carries the overrides; structural keys stay correct.
      const dotenv = parseEnv(await readFile(paths.envPath, 'utf8'));
      expect(dotenv.JWT_TOKEN_TTL).toBe('7200');
      expect(dotenv.MY_FEATURE_FLAG).toBe('on');
      expect(dotenv.TPFWB_INSTANCE_ID).toBe('website1');

      // Persisted on the manifest so they survive future regenerations.
      const manifest = await new ManifestStore('website1', root).read();
      expect(manifest.envOverrides).toEqual({ JWT_TOKEN_TTL: '7200', MY_FEATURE_FLAG: 'on' });

      // Stack recreated so every service reloads the env.
      const calls = base.runner.calls.filter((c) => c.cwd === paths.dir).slice(callsBefore);
      expect(calls.some((c) => c.args[0] === 'up')).toBe(true);

      // get-env reflects the override and classifies managed keys read-only.
      const cfg = await instanceGetEnv(base.d, 'website1');
      expect(cfg.entries.find((e) => e.key === 'JWT_TOKEN_TTL')).toMatchObject({
        value: '7200',
        managed: false,
        overridden: true,
      });
      expect(cfg.entries.find((e) => e.key === 'MY_FEATURE_FLAG')).toMatchObject({ custom: true });
      expect(cfg.entries.find((e) => e.key === 'TPFWB_INSTANCE_ID')?.managed).toBe(true);
    });

    it('survives an address change (overrides re-merged into the regenerated .env)', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      await instanceSetEnv(base.d, 'website1', { overrides: { JWT_TOKEN_TTL: '7200' }, restart: false });

      await instanceSetAddress(base.d, 'website1', { domain: 'moved.example.ch', restart: false });

      const paths = instancePaths('website1', root);
      const dotenv = parseEnv(await readFile(paths.envPath, 'utf8'));
      expect(dotenv.JWT_TOKEN_TTL).toBe('7200');
      // The address-derived key tracked the new domain (override didn't freeze it).
      expect(dotenv.FRONTEND_BASE_URL).toBe('https://moved.example.ch');
    });

    it('refuses manager-controlled keys and invalid names without touching the instance', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      const paths = instancePaths('website1', root);
      const callsBefore = base.runner.calls.filter((c) => c.cwd === paths.dir).length;

      await expect(
        instanceSetEnv(base.d, 'website1', { overrides: { TPFWB_INSTANCE_ID: 'evil' } }),
      ).rejects.toThrow(/managed by the manager/);
      await expect(
        instanceSetEnv(base.d, 'website1', { overrides: { MAILER_DSN: 'smtp://x' } }),
      ).rejects.toThrow(/outbound-email settings/);
      await expect(
        instanceSetEnv(base.d, 'website1', { overrides: { '1BAD': 'x' } }),
      ).rejects.toThrow(/not a valid environment variable name/);

      // Nothing ran and no overrides were persisted.
      expect(base.runner.calls.filter((c) => c.cwd === paths.dir).length).toBe(callsBefore);
      expect((await new ManifestStore('website1', root).read()).envOverrides).toBeUndefined();
    });

    it('refuses a concurrency the scheduler cannot run', async () => {
      const base = await lifecycleDeps();
      await installWebsite1(base.d);
      const paths = instancePaths('website1', root);
      const before = await readFile(paths.envPath, 'utf8');

      for (const value of ['0', '33', 'four']) {
        await expect(
          instanceSetEnv(base.d, 'website1', { overrides: { SCHEDULED_JOBS_CONCURRENCY: value }, restart: false }),
        ).rejects.toThrow('SCHEDULED_JOBS_CONCURRENCY must be a whole number from 1 to 32.');
        expect(await readFile(paths.envPath, 'utf8')).toBe(before);
      }

      await instanceSetEnv(base.d, 'website1', {
        overrides: { SCHEDULED_JOBS_CONCURRENCY: '8' },
        restart: false,
      });
      expect(parseEnv(await readFile(paths.envPath, 'utf8')).SCHEDULED_JOBS_CONCURRENCY).toBe('8');
    });
  });
});
