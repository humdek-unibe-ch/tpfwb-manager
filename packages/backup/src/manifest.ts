// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import {
  PLUGIN_ARTIFACT_VOLUMES,
  UPLOAD_VOLUMES,
  type BackupManifest,
  type BackupOrigin,
  type InstalledPlugin,
} from '@tpfwb/manager-schemas';

export const REQUIRED_BACKUP_AREAS = ['database', 'uploads', 'plugin_artifacts', 'manifest', 'lock'] as const;

export type BackupArea = (typeof REQUIRED_BACKUP_AREAS)[number];

/** File name of one data volume's archive inside a backup directory. */
export function volumeArchiveName(volume: string): string {
  return `${volume}.tgz`;
}

/**
 * The files every backup of an area must contain. The backup writer and the
 * restore validator read the same table, so an area name in `includedAreas`
 * can never again promise files the backup does not hold. The volume areas
 * derive their archives from the shared volume lists (see `@tpfwb/manager-schemas`
 * data-volumes.ts for how area, volume and clone-flag names relate).
 */
export const BACKUP_AREA_FILES: Readonly<Record<BackupArea, readonly string[]>> = {
  database: ['database.sql'],
  uploads: UPLOAD_VOLUMES.map(volumeArchiveName),
  plugin_artifacts: PLUGIN_ARTIFACT_VOLUMES.map(volumeArchiveName),
  manifest: ['tpfwb.instance.json'],
  lock: ['tpfwb.lock.json'],
};

/** Files the named area must contain; `[]` for a name outside {@link BACKUP_AREA_FILES}. */
export function filesForBackupArea(area: string): readonly string[] {
  return Object.hasOwn(BACKUP_AREA_FILES, area) ? BACKUP_AREA_FILES[area as BackupArea] : [];
}

export interface BackupInput {
  instanceId: string;
  tpfwbVersion: string;
  migrationVersion: string;
  plugins: InstalledPlugin[];
  mode?: 'maintenance' | 'online';
  origin: BackupOrigin;
  includedAreas: string[];
  files: { path: string; sha256: string; bytes: number }[];
  createdAt?: string;
  seq?: number;
}

function yyyymmdd(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

export function makeBackupId(instanceId: string, date: Date = new Date(), seq = 1): string {
  return `backup-${yyyymmdd(date)}-${instanceId}-${String(seq).padStart(3, '0')}`;
}

/**
 * Next free same-day sequence number, given the existing backup directory
 * names. Same-day backups previously all defaulted to seq 1 and silently
 * overwrote each other; callers now pick max(existing)+1 instead. Ids of
 * other days/instances and non-backup names are ignored.
 */
export function nextBackupSeq(existingIds: string[], instanceId: string, date: Date): number {
  const prefix = `backup-${yyyymmdd(date)}-${instanceId}-`;
  let max = 0;
  for (const id of existingIds) {
    if (!id.startsWith(prefix)) continue;
    const rest = id.slice(prefix.length);
    if (!/^\d{3,}$/.test(rest)) continue;
    const n = parseInt(rest, 10);
    if (n > max) max = n;
  }
  return max + 1;
}

export function buildBackupManifest(input: BackupInput): BackupManifest {
  if (!input.origin) {
    throw new Error('BackupInput.origin is required (manual | scheduled | pre_update | pre_restore).');
  }
  const createdAt = input.createdAt ?? new Date().toISOString();
  return {
    backupManifestVersion: 1,
    backupId: makeBackupId(input.instanceId, new Date(createdAt), input.seq ?? 1),
    instanceId: input.instanceId,
    createdAt,
    mode: input.mode ?? 'maintenance',
    origin: input.origin,
    tpfwbVersion: input.tpfwbVersion,
    migrationVersion: input.migrationVersion,
    plugins: input.plugins,
    includedAreas: input.includedAreas,
    files: input.files,
  };
}

export interface IntegrityResult {
  ok: boolean;
  errors: string[];
}

/** Verifies recorded file hashes against freshly computed hashes. */
export function verifyBackupIntegrity(
  manifest: BackupManifest,
  actualHashes: Record<string, string>,
): IntegrityResult {
  const errors: string[] = [];
  if (manifest.files.length === 0) errors.push('Backup manifest lists no files.');
  for (const f of manifest.files) {
    const actual = actualHashes[f.path];
    if (actual === undefined) {
      errors.push(`Missing file for integrity check: ${f.path}`);
    } else if (actual.toLowerCase().replace(/^sha256:/, '') !== f.sha256.toLowerCase().replace(/^sha256:/, '')) {
      errors.push(`Checksum mismatch: ${f.path}`);
    }
  }
  return { ok: errors.length === 0, errors };
}
