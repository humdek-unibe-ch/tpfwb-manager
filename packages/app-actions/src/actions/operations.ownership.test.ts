// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Fix-2 regression: a CMS-drained core update under a held web lock must nest
 * its pre-update backup (F99 / nesting gap after fix-1).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendOperationsClient, PendingOperation } from '@tpfwb/manager-core';
import type { InstanceManifest } from '@tpfwb/manager-schemas';
import { InstanceLocks, ManifestStore, instancePaths } from '@tpfwb/manager-instances';
import type { ActionDeps } from './shared.js';
import { instanceBackup } from './backup.js';
import { buildOperationExecutor, drainInstanceOperations } from './operations.js';
import type * as UpdateActions from './update.js';

vi.mock('./update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UpdateActions>();
  return {
    ...actual,
    instanceUpdate: vi.fn(),
    instanceFrontendUpdate: vi.fn(),
    instanceMobilePreviewUpdate: vi.fn(),
  };
});

import { instanceUpdate } from './update.js';

const mockUpdate = vi.mocked(instanceUpdate);

const MANIFEST: InstanceManifest = {
  manifestVersion: 1,
  instanceId: 'website1',
  displayName: 'Website 1',
  domain: 'website1.example.ch',
  mode: 'production',
  createdAt: '2026-06-05T10:00:00+00:00',
  updatedAt: '2026-06-05T10:00:00+00:00',
  registry: { id: 'tpfwb-official', url: 'https://humdek-unibe-ch.github.io/tpfwb-registry/', channel: 'stable' },
  versions: {
    tpfwb: '0.1.0',
    backend: '0.1.0',
    frontend: '0.1.0',
    scheduler: '0.1.0',
    worker: '0.1.0',
    pluginApi: '0.1.0',
  },
  images: {
    backend: 'b',
    frontend: 'f',
    scheduler: 's',
    worker: 'w',
    mysql: 'mysql:8.4',
    redis: 'redis:8.8',
    mercure: 'dunglas/mercure:v1.1.9',
  },
  routing: {
    publicFrontendUrl: 'https://website1.example.ch',
    browserApiPrefix: '/api',
    internalSymfonyUrl: 'http://backend:8080',
    symfonyApiPrefix: '/cms-api/v1',
  },
  installedPlugins: [],
};

function coreOp(overrides: Partial<PendingOperation> = {}): PendingOperation {
  return {
    operationId: 'cms-op-1',
    instanceId: 'website1',
    kind: 'core',
    targetVersion: '0.1.1',
    preflightId: 'pf_1',
    approvalToken: 'tok_1',
    approvedByUserId: 7,
    acceptedMigrationRisk: false,
    destructiveMigration: false,
    ...overrides,
  };
}

function queueClient(queue: PendingOperation[]): BackendOperationsClient {
  let i = 0;
  return {
    fetchPending: async () => (i < queue.length ? queue[i++]! : null),
    postStatus: async () => undefined,
  };
}

describe('CMS drain ownership nesting (fix-2)', () => {
  let root: string;
  let deps: ActionDeps;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'tpfwb-own-'));
    await mkdir(instancePaths('website1', root).dir, { recursive: true });
    await new ManifestStore('website1', root).write(MANIFEST);
    const lockExample = await readFile(
      new URL('../../../schemas/examples/instance-lock.json', import.meta.url),
      'utf8',
    );
    await writeFile(instancePaths('website1', root).lockPath, lockExample);

    deps = {
      root,
      now: () => '2026-11-11T12:00:00.000Z',
      runner: {
        async run(_cwd: string, _args: string[]) {
          return { stdout: '-- dump\n', stderr: '' };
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

    // Simulate takeBackup inside instanceUpdate: run the real backup with the
    // ownership options the executor must pass through.
    mockUpdate.mockImplementation(async (d, id, opts) => {
      const backup = await instanceBackup(d, id, {
        mode: 'online',
        origin: 'pre_update',
        ...(opts?.heldByOperationId ? { heldByOperationId: opts.heldByOperationId } : {}),
        ...(opts?.operationId ? { operationId: opts.operationId } : {}),
      });
      return {
        plan: { status: 'ok', reasons: [], targetVersion: '0.1.1' },
        executed: true,
        report: {
          instanceId: id,
          targetVersion: '0.1.1',
          ok: true,
          rolledBack: false,
          backupId: backup.backupId,
          steps: [{ name: 'backup', status: 'done', detail: backup.backupId }],
        },
      } as unknown as Awaited<ReturnType<typeof instanceUpdate>>;
    });
  });

  afterEach(async () => {
    mockUpdate.mockReset();
    await rm(root, { recursive: true, force: true });
  });

  it('drains a core update under a held lock and takes the pre-update backup', async () => {
    const locks = new InstanceLocks(root);
    const held = await locks.acquire('website1', 'op-cms-drain');
    const client = queueClient([coreOp()]);

    const outcomes = await drainInstanceOperations(deps, 'website1', client, undefined, {
      heldByOperationId: 'op-cms-drain',
      operationId: 'op-cms-drain',
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ result: 'completed', operationId: 'cms-op-1' });
    expect(mockUpdate).toHaveBeenCalledWith(
      deps,
      'website1',
      expect.objectContaining({
        target: '0.1.1',
        heldByOperationId: 'op-cms-drain',
        operationId: 'op-cms-drain',
      }),
    );

    const completed = outcomes[0]!;
    expect(completed.result).toBe('completed');
    if (completed.result === 'completed') {
      expect(completed.report.backupId).toMatch(/^backup-/);
      const dump = await readFile(
        path.join(instancePaths('website1', root).backupsDir, completed.report.backupId!, 'database.sql'),
        'utf8',
      );
      expect(dump).toContain('-- dump');
    }

    await held.release();
  });

  it('refuses the pre-update backup when the drain omits the held operation id', async () => {
    const locks = new InstanceLocks(root);
    const held = await locks.acquire('website1', 'op-cms-drain');
    const client = queueClient([coreOp()]);

    const outcomes = await drainInstanceOperations(deps, 'website1', client);

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      result: 'rejected',
      status: 'failed',
    });
    expect(String((outcomes[0] as { reason?: string }).reason)).toMatch(
      /Refusing to back up|live operation|--force cannot undo a live/i,
    );

    await held.release();
  });

  it('buildOperationExecutor without ownership does not pass heldByOperationId', async () => {
    mockUpdate.mockResolvedValue({
      plan: { status: 'ok', reasons: [], targetVersion: '0.1.1' },
      executed: true,
      report: {
        instanceId: 'website1',
        targetVersion: '0.1.1',
        ok: true,
        rolledBack: false,
        steps: [],
      },
    } as unknown as Awaited<ReturnType<typeof instanceUpdate>>);

    const exec = buildOperationExecutor(deps);
    await exec(
      {
        instanceId: 'website1',
        targetVersion: '0.1.1',
        preflightId: 'pf',
        approvedByUserId: 1,
        audit: {
          at: '2026-11-11T12:00:00.000Z',
          actorUserId: 1,
          requestedInstanceId: 'website1',
          trustedInstanceId: 'website1',
          allowed: true,
          reason: 'test',
        },
      },
      coreOp(),
      async () => undefined,
    );

    const opts = mockUpdate.mock.calls[0]?.[2] as Record<string, unknown> | undefined;
    expect(opts?.heldByOperationId).toBeUndefined();
    expect(opts?.operationId).toBeUndefined();
  });
});
