// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Per-instance mutating-operation lock (exclusive-create lockfiles under
 * `<root>/manager/locks/<instanceId>.lock`). Shared by the web BFF operation
 * runner and CLI/app-actions recovery so a backup pause is never undone while
 * another live operation owns the instance.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function managerStateDir(root: string): string {
  return path.join(root, 'manager');
}

export class InstanceLockedError extends Error {
  constructor(
    public readonly instanceId: string,
    public readonly holder: { operationId: string; acquiredAt: string },
  ) {
    super(
      `Instance "${instanceId}" is busy: operation ${holder.operationId} has been running since ${holder.acquiredAt}. ` +
        'One mutating operation per instance at a time.',
    );
    this.name = 'InstanceLockedError';
  }
}

interface LockFilePayload {
  operationId: string;
  pid: number;
  acquiredAt: string;
}

/**
 * Per-instance mutating-operation lock, backed by exclusive-create lockfiles.
 * Stale locks (their pid no longer alive) are stolen; locks from the CURRENT
 * process are never considered stale.
 */
export class InstanceLocks {
  private readonly dir: string;
  private readonly now: () => Date;

  constructor(root: string, now: () => Date = () => new Date()) {
    this.dir = path.join(managerStateDir(root), 'locks');
    this.now = now;
  }

  private file(instanceId: string): string {
    // Lowercase only (mirrors the BFF route guard): uppercase ids are never
    // produced by the CLI and on case-insensitive filesystems "A" and "a"
    // would collide into the same lockfile.
    if (!/^[a-z0-9][a-z0-9-]*$/.test(instanceId)) throw new Error(`Invalid instance id "${instanceId}".`);
    return path.join(this.dir, `${instanceId}.lock`);
  }

  private async readHolder(instanceId: string): Promise<LockFilePayload | null> {
    try {
      return JSON.parse(await readFile(this.file(instanceId), 'utf8')) as LockFilePayload;
    } catch {
      return null;
    }
  }

  private static pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async acquire(instanceId: string, operationId: string): Promise<{ release: () => Promise<void> }> {
    await mkdir(this.dir, { recursive: true });
    const payload: LockFilePayload = { operationId, pid: process.pid, acquiredAt: this.now().toISOString() };
    const attempt = async (): Promise<boolean> => {
      try {
        await writeFile(this.file(instanceId), JSON.stringify(payload), { flag: 'wx' });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        return false;
      }
    };

    if (!(await attempt())) {
      const holder = await this.readHolder(instanceId);
      // A crashed manager leaves its lockfile behind; a lock whose pid is no
      // longer alive cannot be protecting anything, so steal it. A lock held
      // by THIS process is always genuinely busy.
      const stale = holder !== null && holder.pid !== process.pid && !InstanceLocks.pidAlive(holder.pid);
      if (!stale) {
        throw new InstanceLockedError(instanceId, {
          operationId: holder?.operationId ?? 'unknown',
          acquiredAt: holder?.acquiredAt ?? 'unknown',
        });
      }
      await rm(this.file(instanceId), { force: true });
      if (!(await attempt())) {
        const racer = await this.readHolder(instanceId);
        throw new InstanceLockedError(instanceId, {
          operationId: racer?.operationId ?? 'unknown',
          acquiredAt: racer?.acquiredAt ?? 'unknown',
        });
      }
    }

    return {
      release: async () => {
        // Only remove our own lock (a stale-steal may have replaced it).
        const current = await this.readHolder(instanceId);
        if (current?.operationId === operationId) await rm(this.file(instanceId), { force: true });
      },
    };
  }

  async holder(instanceId: string): Promise<LockFilePayload | null> {
    const holder = await this.readHolder(instanceId);
    if (holder === null) return null;
    // A lock whose owning process is gone is a crash leftover. Report the
    // instance as free (acquire() steals such locks the same way) so the GUI
    // doesn't show it busy forever, and clean the file up best-effort.
    if (holder.pid !== process.pid && !InstanceLocks.pidAlive(holder.pid)) {
      await rm(this.file(instanceId), { force: true });
      return null;
    }
    return holder;
  }
}

export interface InstanceOwnershipOptions {
  /**
   * When the caller already holds {@link InstanceLocks} for this instance
   * (web operation runner), verify that holder and nest — do not acquire again.
   */
  heldByOperationId?: string;
  /** Operation id to record when this call acquires the lock itself. */
  operationId?: string;
}

/**
 * Runs `fn` while this process exclusively owns the instance lock. Nested
 * callers that already hold the lock pass `heldByOperationId`. A live holder
 * always refuses — there is no force bypass.
 */
export async function withInstanceOwnership<T>(
  root: string,
  instanceId: string,
  opts: InstanceOwnershipOptions,
  fn: (operationId: string) => Promise<T>,
): Promise<T> {
  const locks = new InstanceLocks(root);
  if (opts.heldByOperationId) {
    const holder = await locks.holder(instanceId);
    if (holder?.operationId !== opts.heldByOperationId) {
      throw new InstanceLockedError(instanceId, {
        operationId: holder?.operationId ?? 'none',
        acquiredAt: holder?.acquiredAt ?? 'unknown',
      });
    }
    return fn(opts.heldByOperationId);
  }

  const operationId =
    opts.operationId ?? `op-local-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const acquired = await locks.acquire(instanceId, operationId);
  try {
    return await fn(operationId);
  } finally {
    await acquired.release();
  }
}
