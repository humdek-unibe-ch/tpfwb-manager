// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Instance backup actions: consistent checksummed backups, on-disk backup
 * listing, schedule get/set, GFS prune, and the one-shot scheduled-backup run
 * (shared by the web scheduler loop and cron/systemd).
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PLUGIN_ARTIFACT_VOLUMES, UPLOAD_VOLUMES, validateQuiesceJournal } from '@tpfwb/manager-schemas';
import type {
  BackupManifest,
  BackupOrigin,
  BackupQuiesceJournal,
  BackupSchedulePolicy,
  QuiesceJournal,
  UpdateJournal,
} from '@tpfwb/manager-schemas';
import { composeCommands, composeProjectName } from '@tpfwb/manager-docker';
import { evaluateHealth } from '@tpfwb/manager-core';
import {
  InstanceLockedError,
  InventoryStore,
  LockStore,
  ManifestStore,
  instancePaths,
  withInstanceOwnership,
  writeFileAtomic,
  writeJsonAtomic,
} from '@tpfwb/manager-instances';
import {
  DEFAULT_BACKUP_RETENTION,
  buildBackupManifest,
  estimateFootprint,
  isBackupDue,
  makeBackupId,
  nextBackupSeq,
  nextRunAt,
  planPrune,
  validateSchedulePolicy,
  volumeArchiveName,
  type BackupCandidate,
  type FootprintEstimate,
  type PrunePlan,
} from '@tpfwb/manager-backup';
import { redactEnv } from '@tpfwb/manager-support';
import {
  APP_DB_DUMP_CMD,
  errMessage,
  hashFilesIn,
  parseEnv,
  readManifestFriendly,
  realSleep,
  type ActionDeps,
  type OperationProgress,
} from './shared.js';

// ---------------------------------------------------------------------------
// instance backup
// ---------------------------------------------------------------------------

/**
 * Services that write the database or the uploads WITHOUT going through the
 * backend's maintenance gate (job runner, cron-like scheduler). A maintenance
 * backup always silences them.
 */
const BACKGROUND_WRITERS = ['worker', 'scheduler'] as const;
/** When the backend cannot be put in maintenance mode, it is stopped too. */
const ALL_WRITERS = ['backend', ...BACKGROUND_WRITERS] as const;
/** Shown to operators while a maintenance backup runs (same style as the update's message). */
const BACKUP_MAINTENANCE_MESSAGE = 'Backup in progress';
/** Bounded wait for the backend after it had to be stopped and started again. */
const RESUME_HEALTH_ATTEMPTS = 12;
const RESUME_HEALTH_DELAY_MS = 5000;

export interface BackupOptions {
  /**
   * `maintenance` (default): the writers are quiet while the dump and the
   * archives are taken, so both describe the same moment. The backend is put
   * in maintenance mode (clean 503 page, nothing restarts) and worker +
   * scheduler are stopped; when the backend cannot be reached it is stopped
   * too (so a broken instance can still be backed up before a restore/update).
   * Everything is resumed afterwards. `online`: no downtime; an upload or
   * delete during the backup can leave the dump and the archives slightly apart.
   */
  mode?: BackupManifest['mode'];
  origin?: BackupOrigin;
  seq?: number;
  /** Fires as each backup stage starts so the BFF can advance the live UI. */
  onStep?: (step: OperationProgress) => void | Promise<void>;
  /**
   * CLI busy-status escape only: skips the one-shot running-operations scan.
   * Never bypasses a live instance lock (recovery still refuses a live owner).
   */
  force?: boolean;
  /** Optional web-BFF operation id recorded in the quiesce journal. */
  operationId?: string;
  /**
   * When the caller already holds the instance lock (web operation runner),
   * nest under that ownership instead of acquiring again.
   */
  heldByOperationId?: string;
  /**
   * The caller (a core update) already paused the writers and will resume
   * them. Skip recovery, quiesce, resume and `quiesce.json`; the manifest
   * still says `maintenance`.
   */
  keepPaused?: boolean;
}

/** How the writers were silenced; decides how they are brought back. */
type QuiesceState = { via: 'maintenance'; enabledByUs: boolean } | { via: 'stop' };

type MaintenanceProbe = 'enabled' | 'disabled' | 'unreachable';

export interface RecoverQuiesceOptions {
  onStep?: (step: OperationProgress) => void | Promise<void>;
  /**
   * When the caller already holds the instance lock, nest under it. Otherwise
   * recovery acquires exclusive ownership itself. There is no force bypass of
   * a live holder.
   */
  heldByOperationId?: string;
  /** Operation id used when this call acquires the lock itself. */
  operationId?: string;
}

/**
 * Journal file IO. Overwritten only by focused recovery tests that inject
 * read/remove failures (EACCES and friends).
 */
export const quiesceJournalIo = {
  async read(journalPath: string): Promise<string> {
    return readFile(journalPath, 'utf8');
  },
  async remove(journalPath: string): Promise<void> {
    await rm(journalPath);
  },
};

/** `docker compose exec` arguments for a `bin/console` command in the backend container. */
function backendConsole(args: string[]): string[] {
  return ['exec', '-T', 'backend', 'php', 'bin/console', ...args];
}

/**
 * Reads the maintenance state through the backend as JSON
 * (`tpfwb:maintenance --format=json`). Accepts only a parseable object with
 * boolean `enabled`; when present, `forced_by_env` must be boolean and
 * `message` / `since` / `updated_by` must be strings. Anything else (container
 * down, old core, bad JSON, wrong types, non-zero exit) is `unreachable`, so
 * the backup falls back to stopping the backend. No sentence parsing.
 */
export async function probeMaintenance(deps: ActionDeps, instanceDir: string): Promise<MaintenanceProbe> {
  try {
    const { stdout } = await deps.runner.run(
      instanceDir,
      backendConsole(['tpfwb:maintenance', '--format=json']),
    );
    const line = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (!line?.startsWith('{')) return 'unreachable';
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unreachable';
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.enabled !== 'boolean') return 'unreachable';
    if ('forced_by_env' in obj && typeof obj.forced_by_env !== 'boolean') return 'unreachable';
    for (const key of ['message', 'since', 'updated_by'] as const) {
      if (key in obj && typeof obj[key] !== 'string') return 'unreachable';
    }
    return obj.enabled ? 'enabled' : 'disabled';
  } catch {
    return 'unreachable';
  }
}

/** A maintenance backup needs a running instance and must say truthfully what it quiesced. */
async function assertRunningInstance(deps: ActionDeps, instanceId: string): Promise<void> {
  const inventory = await new InventoryStore(deps.root).read().catch(() => null);
  const status = inventory?.instances.find((i) => i.instanceId === instanceId)?.status;
  if (status === undefined) {
    throw new Error(
      `Cannot take a maintenance backup of "${instanceId}": its status is unknown (the server inventory is ` +
        `unreadable or does not list it). Run "tpfwb-manager instance repair ${instanceId}", or take an online ` +
        'backup (--online) if you are sure it is running.',
    );
  }
  if (status === 'disabled' || status === 'removed_keep_data') {
    throw new Error(
      `Cannot take a maintenance backup of "${instanceId}": the instance is ${status}, so nothing is running ` +
        `to back up. Enable it first ("tpfwb-manager instance enable ${instanceId}").`,
    );
  }
}

function quiesceStateFromJournal(journal: BackupQuiesceJournal): QuiesceState {
  return journal.via === 'stop'
    ? { via: 'stop' }
    : { via: 'maintenance', enabledByUs: journal.enabledByUs };
}

function replacingUpdateMessage(instanceId: string, journal: UpdateJournal): string {
  const backupId = journal.backupId ?? '(unknown backup)';
  return (
    `The update of ${instanceId} to ${journal.targetVersion} stopped after the new version was put in place. ` +
    `The site stays closed, because the database may be half changed.\n` +
    `Restore backup ${backupId}: tpfwb-manager instance restore ${instanceId} ${backupId} --apply`
  );
}

/**
 * Reads `quiesce.json` and returns it only when a core update stopped in
 * phase `replacing`. Missing file is `null`. Other I/O errors throw.
 */
export async function readInterruptedUpdate(
  deps: ActionDeps,
  instanceId: string,
): Promise<UpdateJournal | null> {
  const journalPath = instancePaths(instanceId, deps.root).quiesceJournalPath;
  let raw: string;
  try {
    raw = await quiesceJournalIo.read(journalPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(
      `Cannot read quiesce journal at ${journalPath}: ${errMessage(err)}. ` +
        'Fix the file permissions or path, then retry backup or "tpfwb-manager instance repair <id>".',
      { cause: err },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const validated = validateQuiesceJournal(parsed);
  if (!validated.valid || !validated.value) return null;
  if (validated.value.kind === 'update' && validated.value.phase === 'replacing') {
    return validated.value;
  }
  return null;
}

/**
 * Silences every writer. Prefers maintenance mode (the site keeps answering
 * with a clean 503 and nothing restarts); falls back to stopping the backend
 * when it cannot be reached. Writes a quiesce journal **before** changing
 * anything so a crashed manager can be undone later. A failure part-way undoes
 * what was done, so a backup that could not start leaves the site as it was.
 */
async function enterQuiesce(
  deps: ActionDeps,
  instanceId: string,
  instanceDir: string,
  composePath: string,
  step: (phase: string, detail: string) => Promise<void>,
  operationId?: string,
): Promise<QuiesceState> {
  const journalPath = instancePaths(instanceId, deps.root).quiesceJournalPath;
  const probe = await probeMaintenance(deps, instanceDir);
  const startedAt = deps.now?.() ?? new Date().toISOString();

  if (probe === 'unreachable') {
    const journal: QuiesceJournal = {
      kind: 'backup',
      via: 'stop',
      enabledByUs: false,
      startedAt,
      ...(operationId ? { operationId } : {}),
    };
    await writeJsonAtomic(journalPath, journal);
    await step(
      'quiesce',
      'The backend does not answer — stopping backend, worker & scheduler for a consistent backup…',
    );
    try {
      await deps.runner.run(instanceDir, composeCommands.stopServices(ALL_WRITERS));
    } catch (err) {
      const leftovers = await resumeQuiesce(deps, instanceDir, composePath, { via: 'stop' }, journalPath);
      throw withResumeProblems(err, leftovers);
    }
    return { via: 'stop' };
  }

  const state: QuiesceState = { via: 'maintenance', enabledByUs: probe === 'disabled' };
  const journal: QuiesceJournal = {
    kind: 'backup',
    via: 'maintenance',
    enabledByUs: state.enabledByUs,
    startedAt,
    ...(operationId ? { operationId } : {}),
  };
  await writeJsonAtomic(journalPath, journal);
  await step(
    'quiesce',
    state.enabledByUs
      ? 'Switching the site to maintenance mode and pausing worker & scheduler for a consistent backup…'
      : 'Maintenance mode is already on — pausing worker & scheduler for a consistent backup…',
  );
  try {
    if (state.enabledByUs) {
      await deps.runner.run(
        instanceDir,
        backendConsole([
          'tpfwb:maintenance',
          '--enable',
          `--message=${BACKUP_MAINTENANCE_MESSAGE}`,
          '--actor=tpfwb-manager',
        ]),
      );
    }
    await deps.runner.run(instanceDir, composeCommands.stopServices(BACKGROUND_WRITERS));
  } catch (err) {
    const leftovers = await resumeQuiesce(deps, instanceDir, composePath, state, journalPath);
    throw withResumeProblems(err, leftovers);
  }
  return state;
}

/**
 * Brings the instance back. Every step runs even when an earlier one failed;
 * the return value lists what could NOT be undone, each with the command that
 * fixes it by hand. The quiesce journal is removed only when every step
 * succeeded; otherwise it stays so the next manager run can retry.
 */
async function resumeQuiesce(
  deps: ActionDeps,
  instanceDir: string,
  composePath: string,
  state: QuiesceState,
  journalPath: string,
): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (failed: string, fix: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      problems.push(`${failed}: ${errMessage(err)} Fix: ${fix}`);
    }
  };
  const compose = `docker compose -f ${composePath}`;

  if (state.via === 'stop') {
    await attempt(
      'Backend, worker & scheduler could not be started again',
      `${compose} start backend worker scheduler`,
      () => deps.runner.run(instanceDir, composeCommands.startServices(ALL_WRITERS)),
    );
  } else {
    // The site first (that is what visitors see), then the background services.
    if (state.enabledByUs) {
      await attempt(
        'Maintenance mode could not be switched off — the site still shows the maintenance page',
        `${compose} exec backend php bin/console tpfwb:maintenance --disable (or /admin/system in the CMS)`,
        () =>
          deps.runner.run(
            instanceDir,
            backendConsole(['tpfwb:maintenance', '--disable', '--actor=tpfwb-manager']),
          ),
      );
    }
    await attempt(
      'Worker & scheduler could not be started again — background jobs are paused',
      `${compose} start worker scheduler`,
      () => deps.runner.run(instanceDir, composeCommands.startServices(BACKGROUND_WRITERS)),
    );
  }

  if (problems.length === 0) {
    try {
      await quiesceJournalIo.remove(journalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        problems.push(
          `Quiesce journal could not be removed at ${journalPath}: ${errMessage(err)}. ` +
            `The writers were resumed, but recovery is incomplete until the journal is gone. ` +
            `The next backup on this instance, or "tpfwb-manager instance repair <id>", will retry after exclusivity is established.`,
        );
      }
    }
  } else {
    problems.push(
      `A quiesce journal remains at ${journalPath}; the next backup on this instance, or ` +
        `"tpfwb-manager instance repair <id>", will retry after exclusivity is established.`,
    );
  }
  return problems;
}

/**
 * Undoes a leftover backup quiesce journal (manager died while writers were
 * paused). Safe to call when no journal exists. Requires exclusive instance
 * ownership (acquired here, or nested via `heldByOperationId`). A live lock
 * holder always refuses — there is no force bypass.
 */
export async function recoverInterruptedQuiesce(
  deps: ActionDeps,
  instanceId: string,
  opts: RecoverQuiesceOptions = {},
): Promise<{ recovered: boolean; notes: string[] }> {
  try {
    return await withInstanceOwnership(
      deps.root,
      instanceId,
      { heldByOperationId: opts.heldByOperationId, operationId: opts.operationId },
      async () => recoverInterruptedQuiesceOwned(deps, instanceId, opts),
    );
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      throw new Error(
        `Refusing to recover quiesce for "${instanceId}": ${err.message} ` +
          'Wait for that operation to finish. --force cannot undo a live operation.',
        { cause: err },
      );
    }
    throw err;
  }
}

async function recoverInterruptedQuiesceOwned(
  deps: ActionDeps,
  instanceId: string,
  opts: RecoverQuiesceOptions,
): Promise<{ recovered: boolean; notes: string[] }> {
  const paths = instancePaths(instanceId, deps.root);
  let raw: string;
  try {
    raw = await quiesceJournalIo.read(paths.quiesceJournalPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { recovered: false, notes: [] };
    }
    throw new Error(
      `Cannot read quiesce journal at ${paths.quiesceJournalPath}: ${errMessage(err)}. ` +
        'Fix the file permissions or path, then retry backup or "tpfwb-manager instance repair <id>".',
      { cause: err },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Quiesce journal at ${paths.quiesceJournalPath} is not valid JSON. Inspect it and remove or fix it by hand ` +
        `after checking the site; repair does not rewrite a malformed journal.`,
    );
  }
  const validated = validateQuiesceJournal(parsed);
  if (!validated.valid || !validated.value) {
    throw new Error(
      `Quiesce journal at ${paths.quiesceJournalPath} is invalid (${validated.errors.join('; ')}). ` +
        `Inspect it and remove or fix it by hand after checking the site; repair does not rewrite a malformed journal.`,
    );
  }
  const journal = validated.value;

  if (journal.kind === 'update') {
    if (journal.phase === 'replacing') {
      throw new Error(replacingUpdateMessage(instanceId, journal));
    }
    await opts.onStep?.({
      phase: 'recover-quiesce',
      detail: `Undoing interrupted update to ${journal.targetVersion}…`,
    });
    const problems = await resumeQuiesce(
      deps,
      paths.dir,
      paths.composePath,
      { via: 'maintenance', enabledByUs: journal.enabledByUs },
      paths.quiesceJournalPath,
    );
    if (problems.length > 0) {
      throw new Error(
        `Could not recover interrupted update for "${instanceId}":\n- ${problems.join('\n- ')}`,
      );
    }
    return {
      recovered: true,
      notes: [`Undid an update to ${journal.targetVersion} that stopped before anything was changed.`],
    };
  }

  await opts.onStep?.({
    phase: 'recover-quiesce',
    detail: `Undoing interrupted backup quiesce (${journal.via})…`,
  });

  const problems = await resumeQuiesce(
    deps,
    paths.dir,
    paths.composePath,
    quiesceStateFromJournal(journal),
    paths.quiesceJournalPath,
  );
  if (problems.length > 0) {
    throw new Error(
      `Could not recover interrupted quiesce for "${instanceId}":\n- ${problems.join('\n- ')}`,
    );
  }
  return {
    recovered: true,
    notes: [`Undid interrupted backup quiesce (${journal.via}${journal.enabledByUs ? ', maintenance was enabled by us' : ''}).`],
  };
}

/** The error to throw: the original failure, plus anything that could not be resumed. */
function withResumeProblems(failure: unknown, problems: string[]): unknown {
  if (problems.length === 0) return failure;
  return new Error(
    `${errMessage(failure)}\nThe instance could not be fully resumed afterwards:\n- ${problems.join('\n- ')}`,
    { cause: failure },
  );
}

/**
 * After the backend was stopped and started again, waits (bounded) until the
 * required services answer. Returns a problem text, or null when healthy.
 */
async function waitUntilServing(
  deps: ActionDeps,
  instanceId: string,
  routing: { publicFrontendUrl: string; browserApiPrefix: string },
): Promise<string | null> {
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 0; attempt < RESUME_HEALTH_ATTEMPTS; attempt++) {
    const probes = await deps.probeHealth(routing.publicFrontendUrl, routing.browserApiPrefix).catch(() => []);
    const { overall } = evaluateHealth(instanceId, probes, deps.now);
    if (overall === 'healthy' || overall === 'degraded') return null;
    if (attempt < RESUME_HEALTH_ATTEMPTS - 1) await sleep(RESUME_HEALTH_DELAY_MS);
  }
  return (
    `The instance did not report healthy within ${Math.round((RESUME_HEALTH_ATTEMPTS * RESUME_HEALTH_DELAY_MS) / 1000)} s ` +
    `after the backup. Check it with "tpfwb-manager instance health ${instanceId}".`
  );
}

/**
 * Creates a consistent, checksummed backup under
 * `/opt/tpfwb/instances/<id>/backups/<backupId>/`: a MySQL dump, manifest +
 * lock snapshots, a redacted env copy, the compose file, and the uploads +
 * plugin-artifact archives. A backup manifest with per-file checksums is
 * written last so it never hashes itself, and its `mode` states truthfully
 * whether the writers were quiet.
 *
 * Throws instead of writing an incomplete backup (no volume archiving on this
 * host), and instead of claiming `maintenance` for an instance whose state is
 * unknown or that is not running.
 */
export async function instanceBackup(
  deps: ActionDeps,
  instanceId: string,
  opts: BackupOptions = {},
): Promise<{ backupId: string; backupDir: string; manifest: BackupManifest }> {
  const archiveVolume = deps.archiveVolume;
  if (!archiveVolume) {
    throw new Error(
      'This host cannot archive Docker volumes, so it cannot write a complete backup ' +
        '(uploads and plugin artifacts would be missing).',
    );
  }

  try {
    return await withInstanceOwnership(
      deps.root,
      instanceId,
      { heldByOperationId: opts.heldByOperationId, operationId: opts.operationId },
      async (operationId) => instanceBackupOwned(deps, instanceId, { ...opts, operationId }, archiveVolume),
    );
  } catch (err) {
    if (err instanceof InstanceLockedError) {
      throw new Error(
        `Refusing to back up "${instanceId}": ${err.message} ` +
          'Wait for that operation to finish. --force cannot undo a live operation.',
        { cause: err },
      );
    }
    throw err;
  }
}

async function instanceBackupOwned(
  deps: ActionDeps,
  instanceId: string,
  opts: BackupOptions & { operationId: string },
  archiveVolume: NonNullable<ActionDeps['archiveVolume']>,
): Promise<{ backupId: string; backupDir: string; manifest: BackupManifest }> {
  const manifest = await readManifestFriendly(deps, instanceId);
  const lock = await new LockStore(instanceId, deps.root).read();
  const paths = instancePaths(instanceId, deps.root);
  const project = composeProjectName(instanceId);

  // A caller that holds the pause (core update) always produces a maintenance
  // backup: the writers are already quiet, and the manifest must say so.
  const mode = opts.keepPaused ? 'maintenance' : (opts.mode ?? 'maintenance');
  // Checked before anything is written: a refused backup leaves no directory behind.
  if (mode === 'maintenance') await assertRunningInstance(deps, instanceId);

  const createdAt = deps.now?.() ?? new Date().toISOString();
  // Same-day backups must never share an id (the directory would silently be
  // overwritten): pick the next free sequence from what is already on disk.
  const existing = await readdir(paths.backupsDir).catch(() => [] as string[]);
  const seq = opts.seq ?? nextBackupSeq(existing, instanceId, new Date(createdAt));
  const backupId = makeBackupId(instanceId, new Date(createdAt), seq);
  const backupDir = path.join(paths.backupsDir, backupId);
  // A backup without its manifest cannot be restored and retention skips it, so
  // its dump with all personal data would stay for good (F829). Never touches a
  // folder that was there before this backup.
  const discardUnfinished = async (): Promise<void> => {
    if (existing.includes(backupId)) return;
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const includedAreas = ['database', 'manifest', 'lock'];
  const step = async (phase: string, detail: string): Promise<void> => {
    try {
      await opts.onStep?.({ phase, detail });
    } catch {
      // Progress reporting is best-effort; never let it abort a backup.
    }
  };

  // 0. Undo a leftover quiesce from a crashed earlier backup (both modes), then
  //    silence every writer so the dump and the file archives match. They are
  //    resumed below even when the backup fails. The directory is created only
  //    once that worked, so a pause that fails leaves nothing behind. Nested
  //    under the lock already held for this backup.
  //    A core update holds the pause itself (`keepPaused`): do not recover,
  //    quiesce or touch `quiesce.json` here.
  if (!opts.keepPaused) {
    await recoverInterruptedQuiesce(deps, instanceId, {
      heldByOperationId: opts.operationId,
      onStep: opts.onStep,
    });
  }
  const quiesced =
    !opts.keepPaused && mode === 'maintenance'
      ? await enterQuiesce(deps, instanceId, paths.dir, paths.composePath, step, opts.operationId)
      : null;

  let failure: unknown;
  let failed = false;
  try {
    await mkdir(backupDir, { recursive: true });

    // 1. Database dump (mysqldump runs in the db container).
    await step('database', 'Dumping database…');
    await deps.runner.runToFile(
      paths.dir,
      ['exec', '-T', 'mysql', 'sh', '-lc', APP_DB_DUMP_CMD],
      path.join(backupDir, 'database.sql'),
    );

    // 2. Metadata snapshots (manifest + lock + redacted env + compose copy).
    await step('metadata', 'Snapshotting manifest, lock, env & compose…');
    await writeFile(path.join(backupDir, 'tpfwb.instance.json'), JSON.stringify(manifest, null, 2));
    await writeFile(path.join(backupDir, 'tpfwb.lock.json'), JSON.stringify(lock, null, 2));
    const envText = await readFile(paths.envPath, 'utf8').catch(() => '');
    if (envText) {
      const redacted = Object.entries(redactEnv(parseEnv(envText)))
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');
      await writeFile(path.join(backupDir, 'env.redacted'), redacted);
    }
    const composeText = await readFile(paths.composePath, 'utf8').catch(() => '');
    if (composeText) await writeFile(path.join(backupDir, 'compose.yaml'), composeText);

    // 3. Persistent volume archives. Each volume is stored as `<volume>.tgz`;
    // the volume lists (and how areas, volumes and clone flags are named) live
    // in `@tpfwb/manager-schemas` data-volumes.ts, the files each area must hold in
    // `BACKUP_AREA_FILES` — restore refuses a backup that lacks one.
    await step('volumes', 'Archiving uploads & plugin artifacts…');
    for (const volume of UPLOAD_VOLUMES) {
      await archiveVolume(`${project}_${volume}`, path.join(backupDir, volumeArchiveName(volume)));
    }
    includedAreas.push('uploads');
    for (const volume of PLUGIN_ARTIFACT_VOLUMES) {
      await archiveVolume(`${project}_${volume}`, path.join(backupDir, volumeArchiveName(volume)));
    }
    includedAreas.push('plugin_artifacts');
  } catch (err) {
    failed = true;
    failure = err;
    await discardUnfinished();
  }

  // The writers come back whether or not the backup worked. A resume that fails
  // is reported TOGETHER with the backup's own error, never instead of it.
  let resumeProblems: string[] = [];
  if (quiesced) {
    await step(
      'resume',
      quiesced.via === 'stop'
        ? 'Starting backend, worker & scheduler again…'
        : 'Switching maintenance mode off and resuming worker & scheduler…',
    );
    resumeProblems = await resumeQuiesce(
      deps,
      paths.dir,
      paths.composePath,
      quiesced,
      paths.quiesceJournalPath,
    );
    if (quiesced.via === 'stop' && resumeProblems.length === 0) {
      const slow = await waitUntilServing(deps, instanceId, manifest.routing);
      if (slow) resumeProblems.push(slow);
    }
  }
  if (failed) throw withResumeProblems(failure, resumeProblems);

  await step('manifest', 'Writing backup manifest & checksums…');
  let backupManifest: BackupManifest;
  try {
    const files = await hashFilesIn(backupDir, ['backup-manifest.json']);
    backupManifest = buildBackupManifest({
      instanceId,
      tpfwbVersion: manifest.versions.tpfwb,
      migrationVersion: lock.core.migrationVersion,
      plugins: manifest.installedPlugins,
      mode,
      origin: opts.origin ?? 'manual',
      includedAreas,
      files,
      createdAt,
      seq,
    });
    await writeFile(path.join(backupDir, 'backup-manifest.json'), JSON.stringify(backupManifest, null, 2));
  } catch (err) {
    await discardUnfinished();
    throw err;
  }

  // The backup itself is good, but an instance left paused or in maintenance
  // mode must never look like a clean success: say so, and say how to fix it.
  if (resumeProblems.length > 0) {
    throw new Error(
      `Backup ${backupId} was written and is complete, but the instance could not be fully resumed:\n- ` +
        resumeProblems.join('\n- '),
    );
  }

  return { backupId, backupDir, manifest: backupManifest };
}

// ---------------------------------------------------------------------------
// scheduled backups + GFS retention
// ---------------------------------------------------------------------------

/** Free disk required for a scheduled backup when there is no size history yet. */
const MIN_FREE_BYTES_FOR_SCHEDULED_BACKUP = 512 * 1024 * 1024;

/** One on-disk backup, as read back from its `backup-manifest.json`. */
export interface BackupDirEntry {
  /** Directory name == manifest backupId (mismatches are reported, never touched). */
  backupId: string;
  createdAt: string;
  origin: BackupOrigin;
  totalBytes: number;
}

export interface BackupDirListing {
  entries: BackupDirEntry[];
  /** Directories under backups/ that are NOT safe prune candidates. */
  skipped: { name: string; reason: string }[];
}

/**
 * Reads every backup directory of an instance. Only directories whose name
 * matches the manifest's own backupId become candidates — anything else
 * (foreign folders, renamed/corrupt backups) is reported and left alone.
 */
export async function listInstanceBackups(deps: ActionDeps, instanceId: string): Promise<BackupDirListing> {
  const paths = instancePaths(instanceId, deps.root);
  const entries: BackupDirEntry[] = [];
  const skipped: { name: string; reason: string }[] = [];
  let names: string[];
  try {
    names = (await readdir(paths.backupsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return { entries: [], skipped: [] };
  }
  for (const name of names) {
    try {
      const raw = await readFile(path.join(paths.backupsDir, name, 'backup-manifest.json'), 'utf8');
      const manifest = JSON.parse(raw) as BackupManifest;
      if (manifest.backupId !== name) {
        skipped.push({ name, reason: `manifest backupId "${manifest.backupId}" does not match the directory name` });
        continue;
      }
      if (manifest.instanceId !== instanceId) {
        skipped.push({ name, reason: `backup belongs to instance "${manifest.instanceId}"` });
        continue;
      }
      if (!manifest.origin) {
        skipped.push({ name, reason: 'backup-manifest.json is missing required field "origin"' });
        continue;
      }
      entries.push({
        backupId: name,
        createdAt: manifest.createdAt,
        origin: manifest.origin,
        totalBytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0),
      });
    } catch {
      skipped.push({ name, reason: 'missing or unreadable backup-manifest.json' });
    }
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { entries, skipped };
}

// --- scheduler state (<root>/manager/backup-scheduler.json) ----------------

export type ScheduledRunResult = 'succeeded' | 'failed' | 'skipped_low_disk';

interface SchedulerInstanceState {
  /** Last occurrence that was covered (successfully or not) — drives isBackupDue. */
  lastRunAt: string;
  lastResult: ScheduledRunResult;
  lastBackupId?: string;
  lastDetail?: string;
}

interface BackupSchedulerState {
  version: 1;
  instances: Record<string, SchedulerInstanceState>;
}

function schedulerStatePath(root: string): string {
  return path.join(root, 'manager', 'backup-scheduler.json');
}

async function readSchedulerState(root: string): Promise<BackupSchedulerState> {
  try {
    const raw = await readFile(schedulerStatePath(root), 'utf8');
    const parsed = JSON.parse(raw) as BackupSchedulerState;
    if (parsed?.version === 1 && parsed.instances) return parsed;
  } catch {
    // First run / unreadable state: start fresh (worst case one extra backup).
  }
  return { version: 1, instances: {} };
}

async function writeSchedulerState(root: string, state: BackupSchedulerState): Promise<void> {
  await mkdir(path.dirname(schedulerStatePath(root)), { recursive: true });
  await writeFileAtomic(schedulerStatePath(root), JSON.stringify(state, null, 2));
}

// --- schedule get/set -------------------------------------------------------

export interface BackupScheduleStatus {
  instanceId: string;
  /** Policy from the instance manifest; null when never configured. */
  policy: BackupSchedulePolicy | null;
  lastRunAt: string | null;
  lastResult: ScheduledRunResult | null;
  lastBackupId: string | null;
  lastDetail: string | null;
  /** Next scheduled run (ISO); null when disabled/unconfigured. */
  nextRunAt: string | null;
  backups: { count: number; totalBytes: number };
  footprint: FootprintEstimate;
}

export async function instanceBackupScheduleGet(
  deps: ActionDeps,
  instanceId: string,
  now: Date = new Date(),
): Promise<BackupScheduleStatus> {
  const manifest = await new ManifestStore(instanceId, deps.root).read();
  const policy = manifest.backupSchedule ?? null;
  const state = (await readSchedulerState(deps.root)).instances[instanceId] ?? null;
  const lastRunAt = state ? new Date(state.lastRunAt) : null;
  const { entries } = await listInstanceBackups(deps, instanceId);
  const retention = policy?.retention ?? DEFAULT_BACKUP_RETENTION;
  const next = policy ? nextRunAt(policy, lastRunAt, now) : null;
  return {
    instanceId,
    policy,
    lastRunAt: state?.lastRunAt ?? null,
    lastResult: state?.lastResult ?? null,
    lastBackupId: state?.lastBackupId ?? null,
    lastDetail: state?.lastDetail ?? null,
    nextRunAt: next ? next.toISOString() : null,
    backups: { count: entries.length, totalBytes: entries.reduce((sum, e) => sum + e.totalBytes, 0) },
    footprint: estimateFootprint(retention, entries.map((e) => e.totalBytes)),
  };
}

/** Validates and persists the schedule policy on the instance manifest (atomic). */
export async function instanceBackupScheduleSet(
  deps: ActionDeps,
  instanceId: string,
  policy: BackupSchedulePolicy,
  now: Date = new Date(),
): Promise<BackupScheduleStatus> {
  const problems = validateSchedulePolicy(policy);
  if (problems.length > 0) {
    throw new Error(`Invalid backup schedule: ${problems.join(' ')}`);
  }
  const store = new ManifestStore(instanceId, deps.root);
  const manifest = await store.read();
  manifest.backupSchedule = policy;
  manifest.updatedAt = deps.now?.() ?? new Date().toISOString();
  await store.write(manifest);
  return instanceBackupScheduleGet(deps, instanceId, now);
}

// --- prune ------------------------------------------------------------------

export interface PruneExecutionReport {
  plan: PrunePlan;
  /** Backup ids actually deleted (empty on dry runs). */
  deleted: string[];
  /** Directories that were never considered (foreign/corrupt — left alone). */
  skipped: { name: string; reason: string }[];
  dryRun: boolean;
}

/**
 * Applies GFS retention to one instance's backups. Deletes ONLY directories
 * that (a) the retention plan lists, (b) match the strict backup-id pattern of
 * THIS instance, and (c) resolve to a direct child of the instance's backups
 * directory. Everything else is reported, never touched.
 */
export async function instanceBackupPrune(
  deps: ActionDeps,
  instanceId: string,
  opts: { dryRun?: boolean; now?: Date } = {},
): Promise<PruneExecutionReport> {
  const paths = instancePaths(instanceId, deps.root);
  const manifest = await new ManifestStore(instanceId, deps.root).read();
  const retention = manifest.backupSchedule?.retention ?? DEFAULT_BACKUP_RETENTION;
  const now = opts.now ?? (deps.now ? new Date(deps.now()) : new Date());

  const { entries, skipped } = await listInstanceBackups(deps, instanceId);
  const candidates: BackupCandidate[] = entries.map((e) => ({
    backupId: e.backupId,
    createdAt: e.createdAt,
    origin: e.origin,
  }));
  const plan = planPrune(candidates, retention, now);

  const deleted: string[] = [];
  if (!opts.dryRun) {
    // Defense in depth: the id pattern is instance-scoped, and the resolved
    // path must stay a direct child of backups/ — anything else is skipped.
    const idPattern = new RegExp(`^backup-\\d{8}-${instanceId}-\\d{3,}$`);
    const backupsRoot = path.resolve(paths.backupsDir);
    for (const decision of plan.prune) {
      if (!idPattern.test(decision.backupId)) {
        skipped.push({ name: decision.backupId, reason: 'prune refused: id does not match this instance\'s backup pattern' });
        continue;
      }
      const dir = path.resolve(backupsRoot, decision.backupId);
      if (path.dirname(dir) !== backupsRoot) {
        skipped.push({ name: decision.backupId, reason: 'prune refused: path escapes the backups directory' });
        continue;
      }
      await rm(dir, { recursive: true, force: true });
      deleted.push(decision.backupId);
    }
  }

  return { plan, deleted, skipped, dryRun: opts.dryRun ?? false };
}

// --- the scheduled run (one-shot; the web loop and cron both call this) ------

export interface ScheduledBackupRunEntry {
  instanceId: string;
  action: 'backup_taken' | 'skipped_not_due' | 'skipped_not_active' | 'skipped_low_disk' | 'failed';
  backupId?: string;
  prunedCount?: number;
  detail?: string;
}

export interface ScheduledBackupRunReport {
  entries: ScheduledBackupRunEntry[];
}

/**
 * Cheap due-peek (no journal, no side effects): is a scheduled backup due for
 * this instance right now? Used by the web scheduler loop to avoid creating
 * an operation record on every idle tick.
 */
export async function instanceHasDueScheduledBackup(
  deps: ActionDeps,
  instanceId: string,
  now: Date = new Date(),
): Promise<boolean> {
  let policy: BackupSchedulePolicy | undefined;
  try {
    policy = (await new ManifestStore(instanceId, deps.root).read()).backupSchedule;
  } catch {
    return false; // broken manifest: never attempt a backup blind
  }
  if (!policy?.enabled) return false;
  const state = (await readSchedulerState(deps.root)).instances[instanceId];
  return isBackupDue(policy, state ? new Date(state.lastRunAt) : null, now);
}

/**
 * Takes ONE instance's due scheduled backup (disk preflight, backup tagged
 * `scheduled`, GFS prune) and records the attempt. Every attempted occurrence
 * (success, failure, low-disk skip) is marked covered, so the next attempt
 * happens at the NEXT scheduled occurrence — a failing nightly backup never
 * retries in a tight loop, and a manager that was down catches up exactly
 * once. Re-checks dueness itself, so concurrent callers (web loop vs cron)
 * cover an occurrence only once.
 */
export async function instanceRunScheduledBackup(
  deps: ActionDeps,
  instanceId: string,
  opts: {
    now?: Date;
    log?: (line: string) => void;
    heldByOperationId?: string;
    operationId?: string;
  } = {},
): Promise<ScheduledBackupRunEntry> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (deps.now ? new Date(deps.now()) : new Date());

  const policy = (await new ManifestStore(instanceId, deps.root).read()).backupSchedule;
  if (!policy?.enabled) {
    return { instanceId, action: 'skipped_not_due', detail: 'no enabled backup schedule' };
  }

  // Re-read the state at run time so a concurrent run (web loop vs cron)
  // observes the freshest lastRunAt and the occurrence is covered once.
  const instanceState = (await readSchedulerState(deps.root)).instances[instanceId];
  if (!isBackupDue(policy, instanceState ? new Date(instanceState.lastRunAt) : null, now)) {
    return { instanceId, action: 'skipped_not_due' };
  }

  const record = async (s: SchedulerInstanceState): Promise<void> => {
    const fresh = await readSchedulerState(deps.root);
    fresh.instances[instanceId] = s;
    await writeSchedulerState(deps.root, fresh);
  };

  // Disk budget: require 2x the newest backup size (or the floor) free.
  const { entries: existing } = await listInstanceBackups(deps, instanceId);
  const footprint = estimateFootprint(policy.retention, existing.map((e) => e.totalBytes));
  const requiredFree = Math.max(footprint.requiredFreeBytes, MIN_FREE_BYTES_FOR_SCHEDULED_BACKUP);
  try {
    const facts = await deps.resourceFacts([]);
    if (facts.diskBytesFree < requiredFree) {
      const detail =
        `free disk ${Math.round(facts.diskBytesFree / 1024 / 1024)} MiB is below the required ` +
        `${Math.round(requiredFree / 1024 / 1024)} MiB — backup skipped, will retry at the next occurrence`;
      log(`Scheduled backup for ${instanceId} skipped: ${detail}.`);
      await record({ lastRunAt: now.toISOString(), lastResult: 'skipped_low_disk', lastDetail: detail });
      return { instanceId, action: 'skipped_low_disk', detail };
    }
  } catch {
    // Resource probing unavailable: proceed — the backup itself will fail
    // loudly if the disk is actually full.
  }

  try {
    const backup = await instanceBackup(deps, instanceId, {
      mode: 'online',
      origin: 'scheduled',
      ...(opts.heldByOperationId ? { heldByOperationId: opts.heldByOperationId } : {}),
      ...(opts.operationId ? { operationId: opts.operationId } : {}),
    });
    const prune = await instanceBackupPrune(deps, instanceId, { now });
    log(`Scheduled backup ${backup.backupId} for ${instanceId} done (${prune.deleted.length} pruned).`);
    await record({ lastRunAt: now.toISOString(), lastResult: 'succeeded', lastBackupId: backup.backupId });
    return { instanceId, action: 'backup_taken', backupId: backup.backupId, prunedCount: prune.deleted.length };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`Scheduled backup for ${instanceId} FAILED: ${detail}`);
    await record({ lastRunAt: now.toISOString(), lastResult: 'failed', lastDetail: detail });
    return { instanceId, action: 'failed', detail };
  }
}

/**
 * Runs every instance's due scheduled backup, then prunes by the retention
 * policy. One-shot and idle-safe: instances without an enabled policy are
 * ignored and covered occurrences are skipped. Used by cron / systemd timers;
 * the persistent web server runs the same per-instance path through its
 * journaled scheduler loop.
 */
export async function serverRunScheduledBackups(
  deps: ActionDeps,
  opts: { now?: Date; log?: (line: string) => void } = {},
): Promise<ScheduledBackupRunReport> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (deps.now ? new Date(deps.now()) : new Date());
  const entries: ScheduledBackupRunEntry[] = [];

  let inventory;
  try {
    inventory = await new InventoryStore(deps.root).read();
  } catch {
    log('Scheduled backups: server not initialized yet — nothing to do.');
    return { entries };
  }

  for (const instance of inventory.instances) {
    const instanceId = instance.instanceId;
    let policy: BackupSchedulePolicy | undefined;
    try {
      policy = (await new ManifestStore(instanceId, deps.root).read()).backupSchedule;
    } catch (err) {
      // Broken manifest: no policy can be read; never attempt a backup blind.
      log(`Scheduled backups: cannot read manifest of ${instanceId}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!policy?.enabled) continue;

    if (instance.status !== 'active') {
      entries.push({ instanceId, action: 'skipped_not_active', detail: `instance status is "${instance.status}"` });
      continue;
    }

    entries.push(await instanceRunScheduledBackup(deps, instanceId, { now, log }));
  }

  return { entries };
}
