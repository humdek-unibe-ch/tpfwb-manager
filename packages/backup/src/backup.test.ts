// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest';
import type { BackupManifest } from '@tpfwb/manager-schemas';
import {
  BACKUP_AREA_FILES,
  REQUIRED_BACKUP_AREAS,
  buildBackupManifest,
  filesForBackupArea,
  makeBackupId,
  nextBackupSeq,
  verifyBackupIntegrity,
  volumeArchiveName,
} from './manifest.js';
import { planRestore, validateBackupForRestore, type RestoreRequest } from './restore.js';
import { planClone } from './clone.js';

/** Every file a complete backup holds (one entry per `BACKUP_AREA_FILES` file). */
const COMPLETE_FILES = [
  'database.sql',
  'tpfwb.instance.json',
  'tpfwb.lock.json',
  'form_files.tgz',
  'assets.tgz',
  'plugin_artifacts.tgz',
  'plugin_artifacts_public.tgz',
].map((p) => ({ path: p, sha256: 'abc', bytes: 100 }));
const hashesOf = (files: { path: string; sha256: string }[]): Record<string, string> =>
  Object.fromEntries(files.map((f) => [f.path, f.sha256]));

const baseManifest: BackupManifest = buildBackupManifest({
  instanceId: 'website1',
  tpfwbVersion: '1.4.2',
  migrationVersion: 'Version20260605081254',
  plugins: [{ id: 'survey-js', version: '1.3.0' }],
  origin: 'manual',
  includedAreas: ['database', 'uploads', 'plugin_artifacts', 'manifest', 'lock'],
  files: COMPLETE_FILES,
  createdAt: '2026-06-05T10:00:00Z',
});

describe('backup manifest', () => {
  it('builds a deterministic backup id', () => {
    expect(makeBackupId('website1', new Date('2026-06-05T10:00:00Z'), 1)).toBe('backup-20260605-website1-001');
  });

  it('verifies integrity and detects mismatches', () => {
    expect(verifyBackupIntegrity(baseManifest, hashesOf(COMPLETE_FILES)).ok).toBe(true);
    const bad = verifyBackupIntegrity(baseManifest, { ...hashesOf(COMPLETE_FILES), 'database.sql': 'zzz' });
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatch(/mismatch/i);
  });

  it('requires origin and preserves an explicit origin', () => {
    expect(baseManifest.origin).toBe('manual');
    const scheduled = buildBackupManifest({
      instanceId: 'website1',
      tpfwbVersion: '1.4.2',
      migrationVersion: 'V1',
      plugins: [],
      origin: 'scheduled',
      includedAreas: ['database'],
      files: [],
      createdAt: '2026-06-05T10:00:00Z',
    });
    expect(scheduled.origin).toBe('scheduled');
    expect(() =>
      buildBackupManifest({
        instanceId: 'website1',
        tpfwbVersion: '1.4.2',
        migrationVersion: 'V1',
        plugins: [],
        origin: undefined as unknown as 'manual',
        includedAreas: ['database'],
        files: [],
      }),
    ).toThrow(/origin is required/);
  });
});

describe('nextBackupSeq (same-day collision guard)', () => {
  const day = new Date('2026-06-05T10:00:00Z');

  it('starts at 1 for an empty backups directory', () => {
    expect(nextBackupSeq([], 'website1', day)).toBe(1);
  });

  it('continues after the highest existing same-day sequence', () => {
    const existing = ['backup-20260605-website1-001', 'backup-20260605-website1-003'];
    expect(nextBackupSeq(existing, 'website1', day)).toBe(4);
  });

  it('ignores other days, other instances and non-backup names', () => {
    const existing = [
      'backup-20260604-website1-009', // yesterday
      'backup-20260605-website2-001', // other instance
      'backup-20260605-website1-abc', // malformed seq
      'notes.txt',
    ];
    expect(nextBackupSeq(existing, 'website1', day)).toBe(1);
  });

  it('never reuses an id even when an instance id is a prefix of another', () => {
    // "website1" must not match "website1-copy" backups.
    const existing = ['backup-20260605-website1-copy-002'];
    expect(nextBackupSeq(existing, 'website1', day)).toBe(1);
    expect(nextBackupSeq(existing, 'website1-copy', day)).toBe(3);
  });
});

describe('validateBackupForRestore', () => {
  const required = ['database', 'uploads', 'manifest', 'lock'];

  it('accepts a matching, complete backup', () => {
    const req: RestoreRequest = { targetInstanceId: 'website1', backupId: baseManifest.backupId, mode: 'same_instance' };
    expect(validateBackupForRestore(req, baseManifest, required).ok).toBe(true);
  });

  it('refuses a backup belonging to a different instance', () => {
    const req: RestoreRequest = { targetInstanceId: 'website2', backupId: baseManifest.backupId, mode: 'same_instance' };
    const r = validateBackupForRestore(req, baseManifest, required);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/belongs to instance/);
  });

  it('allows cross-instance restore only under disaster-recovery import', () => {
    const req: RestoreRequest = {
      targetInstanceId: 'website2',
      backupId: baseManifest.backupId,
      mode: 'same_instance',
      disasterRecoveryImport: true,
    };
    expect(validateBackupForRestore(req, baseManifest, required).ok).toBe(true);
  });

  it('refuses when a required data area is missing', () => {
    const manifest = { ...baseManifest, includedAreas: ['database'] };
    const req: RestoreRequest = { targetInstanceId: 'website1', backupId: baseManifest.backupId, mode: 'same_instance' };
    const r = validateBackupForRestore(req, manifest, required);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/required data area/);
  });

  describe('every area carries its files (regression: restore used to accept a backup without upload archives)', () => {
    const req: RestoreRequest = { targetInstanceId: 'website1', backupId: baseManifest.backupId, mode: 'same_instance' };
    const withoutFiles = (...names: string[]): BackupManifest => ({
      ...baseManifest,
      files: COMPLETE_FILES.filter((f) => !names.includes(f.path)),
    });

    it('accepts a complete backup, including the on-disk checksums', () => {
      const r = validateBackupForRestore(req, baseManifest, [...REQUIRED_BACKUP_AREAS], hashesOf(COMPLETE_FILES));
      expect(r.errors).toEqual([]);
      expect(r.ok).toBe(true);
    });

    it('refuses an area name that promises archives the backup does not hold', () => {
      const r = validateBackupForRestore(req, withoutFiles('form_files.tgz', 'assets.tgz'), [...REQUIRED_BACKUP_AREAS]);
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual([
        'Backup area "uploads" is incomplete: form_files.tgz is not part of the backup.',
        'Backup area "uploads" is incomplete: assets.tgz is not part of the backup.',
      ]);
    });

    it('treats the old single uploads.tgz layout like any other incomplete backup (no legacy branch)', () => {
      const oldLayout: BackupManifest = {
        ...baseManifest,
        files: [
          ...COMPLETE_FILES.filter((f) => !['form_files.tgz', 'assets.tgz'].includes(f.path)),
          { path: 'uploads.tgz', sha256: 'abc', bytes: 100 },
        ],
      };
      const r = validateBackupForRestore(req, oldLayout, [...REQUIRED_BACKUP_AREAS]);
      expect(r.ok).toBe(false);
      expect(r.errors.join(' ')).toMatch(/form_files\.tgz is not part of the backup/);
      expect(r.errors.join(' ')).not.toMatch(/legacy|old format|uploads\.tgz/i);
    });

    it('names the missing plugin archive, database dump and snapshots too', () => {
      const r = validateBackupForRestore(
        req,
        withoutFiles('plugin_artifacts_public.tgz', 'database.sql', 'tpfwb.lock.json'),
        [...REQUIRED_BACKUP_AREAS],
      );
      expect(r.errors).toEqual([
        'Backup area "database" is incomplete: database.sql is not part of the backup.',
        'Backup area "plugin_artifacts" is incomplete: plugin_artifacts_public.tgz is not part of the backup.',
        'Backup area "lock" is incomplete: tpfwb.lock.json is not part of the backup.',
      ]);
    });

    it('also checks an area the backup claims but the caller did not require', () => {
      const r = validateBackupForRestore(req, withoutFiles('assets.tgz'), ['database']);
      expect(r.errors).toEqual(['Backup area "uploads" is incomplete: assets.tgz is not part of the backup.']);
    });

    it('still reports a listed file that is missing on disk (integrity check)', () => {
      const hashes = hashesOf(COMPLETE_FILES.filter((f) => f.path !== 'assets.tgz'));
      const r = validateBackupForRestore(req, baseManifest, [...REQUIRED_BACKUP_AREAS], hashes);
      expect(r.ok).toBe(false);
      expect(r.errors).toEqual(['Missing file for integrity check: assets.tgz']);
    });
  });
});

describe('BACKUP_AREA_FILES', () => {
  it('derives the volume archives from the volume names (<volume>.tgz)', () => {
    expect(volumeArchiveName('form_files')).toBe('form_files.tgz');
    expect(BACKUP_AREA_FILES.uploads).toEqual(['form_files.tgz', 'assets.tgz']);
    expect(BACKUP_AREA_FILES.plugin_artifacts).toEqual(['plugin_artifacts.tgz', 'plugin_artifacts_public.tgz']);
  });

  it('lists a file set for every required area and nothing for unknown names', () => {
    for (const area of REQUIRED_BACKUP_AREAS) expect(filesForBackupArea(area).length).toBeGreaterThan(0);
    expect(filesForBackupArea('something-else')).toEqual([]);
    // Names that exist on every object must not leak through the lookup.
    expect(filesForBackupArea('constructor')).toEqual([]);
    expect(filesForBackupArea('__proto__')).toEqual([]);
  });

  it('covers exactly the files a complete backup is made of', () => {
    const all = REQUIRED_BACKUP_AREAS.flatMap((a) => [...filesForBackupArea(a)]).sort();
    expect(all).toEqual(COMPLETE_FILES.map((f) => f.path).sort());
  });
});

describe('planRestore', () => {
  it('preserves volumes and secrets on same-instance restore', () => {
    const plan = planRestore(
      { targetInstanceId: 'website1', backupId: baseManifest.backupId, mode: 'same_instance' },
      baseManifest,
    );
    expect(plan.preserveSecrets).toBe(true);
    // Every data volume survives the stop, including plugin_artifacts_public
    // (the old hand-written list forgot it).
    expect(plan.preservedDuringStop).toEqual([
      'mysql_data',
      'plugin_artifacts',
      'plugin_artifacts_public',
      'form_files',
      'assets',
    ]);
    expect(plan.forbiddenCommands.join(' ')).toContain('down -v');
  });

  it('generates new secrets on restore-as-clone', () => {
    const plan = planRestore(
      { targetInstanceId: 'website1-copy', backupId: baseManifest.backupId, mode: 'restore_as_clone', newDomain: 'copy.example.ch' },
      baseManifest,
    );
    expect(plan.generateNewSecrets).toBe(true);
    expect(plan.preserveSecrets).toBe(false);
  });
});

describe('planClone', () => {
  const sourceLock = {
    lockfileVersion: 1,
    generatedAt: '2026-06-05T10:00:00Z',
    registry: { id: 'x', url: 'https://r/', metadataSha256: 'sha256:a' },
    core: {
      version: '1.4.2',
      backendImageDigest: 'sha256:b',
      frontendImageDigest: 'sha256:f',
      schedulerImageDigest: 'sha256:s',
      workerImageDigest: 'sha256:w',
      migrationVersion: 'V1',
      pluginApiVersion: '2.1',
      signedPayloadSha256: 'sha256:p',
      requiredFrontendRange: '>=1.4.0 <1.5.0',
    },
    services: {
      mysql: { image: 'mysql:8.4', digest: 'sha256:m' },
      redis: { image: 'redis:8.8', digest: 'sha256:r' },
      mercure: { image: 'dunglas/mercure:v1.1.9', digest: 'sha256:me' },
    },
    plugins: {},
  } as const;

  it('preserves versions and generates new secrets', () => {
    const plan = planClone(
      { sourceInstanceId: 'website1', targetInstanceId: 'website1-staging', targetDomain: 'staging.example.ch' },
      sourceLock,
    );
    expect(plan.steps).toContain(`pin core/plugin versions from source lock (core ${sourceLock.core.version})`);
    expect(plan.generateNewSecrets).toBe(true);
    expect(plan.newlyGeneratedSecrets).toContain('APP_SECRET');
  });

  it('refuses cloning onto the same id or domain', () => {
    expect(() =>
      planClone({ sourceInstanceId: 'a', targetInstanceId: 'a', targetDomain: 'x.example.ch' }, sourceLock),
    ).toThrow(/differ/);
    expect(() =>
      planClone(
        { sourceInstanceId: 'a', targetInstanceId: 'b', targetDomain: 'dup.example.ch', sourceDomain: 'dup.example.ch' },
        sourceLock,
      ),
    ).toThrow(/reuse the source domain/);
  });

  it('refuses to skip new-secret generation', () => {
    expect(() =>
      planClone(
        { sourceInstanceId: 'a', targetInstanceId: 'b', targetDomain: 'x.example.ch', generateNewSecrets: false },
        sourceLock,
      ),
    ).toThrow(/separate security boundary/);
  });
});
