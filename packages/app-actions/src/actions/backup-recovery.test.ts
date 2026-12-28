// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Focused regressions for quiesce recovery ownership, journal I/O failures,
 * and the maintenance JSON probe contract (fix-1 / F99 / F100).
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InstanceLocks, instancePaths, writeJsonAtomic } from '@tpfwb/manager-instances';
import type { ActionDeps } from '../index.js';
import {
  instanceBackup,
  probeMaintenance,
  quiesceJournalIo,
  recoverInterruptedQuiesce,
} from './backup.js';
import { instanceRepair } from './support.js';

const JOURNAL = {
  kind: 'backup' as const,
  via: 'maintenance' as const,
  enabledByUs: true,
  startedAt: '2026-11-11T10:00:00.000Z',
};

describe('backup recovery ownership and journal I/O', () => {
  let root: string;
  let calls: string[];
  let deps: ActionDeps;
  const realRemove = quiesceJournalIo.remove.bind(quiesceJournalIo);
  const realRead = quiesceJournalIo.read.bind(quiesceJournalIo);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'tpfwb-recovery-'));
    calls = [];
    await mkdir(path.join(root, 'instances', 'website1'), { recursive: true });
    await writeFile(path.join(root, 'instances', 'website1', 'compose.yaml'), 'services: {}\n');
    deps = {
      root,
      now: () => '2026-11-11T12:00:00.000Z',
      runner: {
        async run(_dir: string, args: string[]) {
          const joined = args.join(' ');
          calls.push(joined);
          if (joined.includes('tpfwb:maintenance') && joined.includes('--format=json')) {
            return {
              stdout:
                JSON.stringify({
                  enabled: false,
                  forced_by_env: false,
                  message: '',
                  since: '',
                  updated_by: '',
                }) + '\n',
              stderr: '',
            };
          }
          return { stdout: '', stderr: '' };
        },
        async runToFile(cwd: string, args: string[], outFile: string) {
          await writeFile(outFile, (await this.run(cwd, args)).stdout);
        },
      },
      archiveVolume: async (_v: string, outFile: string) => {
        await writeFile(outFile, 'archive-bytes');
      },
      probeHealth: async () => [],
      resourceFacts: async () => ({
        cpus: 2,
        memBytesTotal: 8e9,
        memBytesAvailable: 4e9,
        diskBytesFree: 50e9,
        diskBytesTotal: 100e9,
      }),
      resolveServiceDigests: async () => ({}),
      secretIO: {
        async writeFileAtomic() {
          /* unused */
        },
        async chmod() {
          /* unused */
        },
      },
    } as unknown as ActionDeps;
  });

  afterEach(() => {
    quiesceJournalIo.remove = realRemove;
    quiesceJournalIo.read = realRead;
  });

  async function writeLeftoverJournal(): Promise<string> {
    const journalPath = instancePaths('website1', root).quiesceJournalPath;
    await writeJsonAtomic(journalPath, JOURNAL);
    return journalPath;
  }

  it('refuses ordinary and forced repair while a live backup holds the instance lock', async () => {
    const journalPath = await writeLeftoverJournal();
    const locks = new InstanceLocks(root);
    const held = await locks.acquire('website1', 'op-active-backup');
    calls = [];

    await expect(instanceRepair(deps, 'website1')).rejects.toThrow(/live operation|--force cannot undo a live/i);
    await expect(instanceRepair(deps, 'website1', { force: true })).rejects.toThrow(
      /live operation|--force cannot undo a live/i,
    );

    expect(calls.some((c) => c.includes('--disable'))).toBe(false);
    expect(calls.some((c) => c.startsWith('start'))).toBe(false);
    expect(await readFile(journalPath, 'utf8')).toContain('"kind": "backup"');

    await held.release();
  });

  it('refuses a second backup while a live owner holds the lock', async () => {
    await writeLeftoverJournal();
    const locks = new InstanceLocks(root);
    const held = await locks.acquire('website1', 'op-active-backup');
    calls = [];

    await expect(instanceBackup(deps, 'website1')).rejects.toThrow(/live operation|--force cannot undo a live/i);
    await expect(instanceBackup(deps, 'website1', { force: true })).rejects.toThrow(
      /live operation|--force cannot undo a live/i,
    );
    expect(calls.some((c) => c.includes('--disable'))).toBe(false);

    await held.release();
  });

  it('recovers an abandoned journal once exclusive ownership is free', async () => {
    const journalPath = await writeLeftoverJournal();
    calls = [];

    const res = await recoverInterruptedQuiesce(deps, 'website1');
    expect(res.recovered).toBe(true);
    expect(calls.some((c) => c.includes('tpfwb:maintenance') && c.includes('--disable'))).toBe(true);
    expect(calls.some((c) => c.includes('start') && c.includes('worker'))).toBe(true);
    await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('surfaces an unreadable journal and does not claim recovery', async () => {
    await writeLeftoverJournal();
    quiesceJournalIo.read = async () => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    };

    await expect(recoverInterruptedQuiesce(deps, 'website1')).rejects.toThrow(/Cannot read quiesce journal/);
  });

  it('surfaces journal removal failure as incomplete recovery and keeps the journal', async () => {
    const journalPath = await writeLeftoverJournal();
    quiesceJournalIo.remove = async () => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    };

    await expect(recoverInterruptedQuiesce(deps, 'website1')).rejects.toThrow(
      /could not be removed|Could not recover interrupted quiesce/i,
    );
    expect(await readFile(journalPath, 'utf8')).toContain('"kind": "backup"');
  });
});

describe('maintenance JSON probe contract', () => {
  function depsWithStdout(stdout: string, exitThrow = false): ActionDeps {
    return {
      root: '/tmp',
      runner: {
        async run(_cwd: string, _args: string[]) {
          if (exitThrow) throw new Error('Command failed with exit code 1');
          return { stdout, stderr: '' };
        },
        async runToFile(cwd: string, args: string[], outFile: string) {
          await writeFile(outFile, (await this.run(cwd, args)).stdout);
        },
      },
    } as unknown as ActionDeps;
  }

  it('accepts enabled true/false with typed optional metadata', async () => {
    expect(
      await probeMaintenance(
        depsWithStdout(
          JSON.stringify({
            enabled: true,
            forced_by_env: false,
            message: 'x',
            since: '2026-11-11T00:00:00Z',
            updated_by: 'ops',
          }) + '\n',
        ),
        '/tmp/i',
      ),
    ).toBe('enabled');
    expect(
      await probeMaintenance(
        depsWithStdout(JSON.stringify({ enabled: false }) + '\n'),
        '/tmp/i',
      ),
    ).toBe('disabled');
  });

  it('rejects malformed metadata and non-zero exit as unreachable', async () => {
    expect(
      await probeMaintenance(
        depsWithStdout(JSON.stringify({ enabled: true, forced_by_env: 'no' }) + '\n'),
        '/tmp/i',
      ),
    ).toBe('unreachable');
    expect(
      await probeMaintenance(
        depsWithStdout(JSON.stringify({ enabled: true, message: 1 }) + '\n'),
        '/tmp/i',
      ),
    ).toBe('unreachable');
    expect(
      await probeMaintenance(depsWithStdout('Maintenance mode is currently disabled.\n'), '/tmp/i'),
    ).toBe('unreachable');
    expect(await probeMaintenance(depsWithStdout('', true), '/tmp/i')).toBe('unreachable');
  });
});
