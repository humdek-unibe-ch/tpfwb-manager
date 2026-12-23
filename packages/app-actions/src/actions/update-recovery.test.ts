// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Recovery of a core update that was cut off: phase `paused` reopens the
 * site, phase `replacing` keeps it closed until a restore (F94, D359).
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import nacl from 'tweetnacl';
import type { TrustedKeysFile, UpdateJournal } from '@tpfwb/manager-schemas';
import { RecordingComposeRunner, type ComposeResult } from '@tpfwb/manager-docker';
import { canonicalize, sha256Hex, type Fetcher, type FetchResponse } from '@tpfwb/manager-registry';
import { InstanceLocks, instancePaths, writeJsonAtomic } from '@tpfwb/manager-instances';
import type { ActionDeps } from './shared.js';
import {
  instanceBackup,
  instanceInstall,
  instanceRepair,
  instanceRestore,
  instanceUpdate,
  serverInit,
} from './index.js';

const examplesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'schemas',
  'examples',
);
const readExample = (n: string) => readFile(path.join(examplesDir, n), 'utf8');

const DEV_KEY_ID = 'tpfwb-dev-fixture';
const devSeed = createHash('sha256').update('tpfwb-dev-registry-signing-key-v1').digest();
const devKeyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(devSeed));
const REGISTRY_URL = 'https://humdek-unibe-ch.github.io/tpfwb-registry/';
const INSTANCE = 'website1';
const BACKUP_ID = 'backup-cut-off';

function sign(bodyWithoutSecurity: Record<string, unknown>): Record<string, string> {
  const payload = canonicalize(bodyWithoutSecurity);
  const sig = nacl.sign.detached(new Uint8Array(Buffer.from(payload, 'utf8')), devKeyPair.secretKey);
  return {
    signature: Buffer.from(sig).toString('base64'),
    keyId: DEV_KEY_ID,
    signedPayloadSha256: `sha256:${sha256Hex(payload)}`,
  };
}

class FixtureFetcher implements Fetcher {
  constructor(private readonly map: Record<string, string>) {}
  async fetch(url: string): Promise<FetchResponse> {
    for (const [suffix, body] of Object.entries(this.map)) {
      if (url.endsWith(suffix)) return { ok: true, status: 200, text: body };
    }
    return { ok: false, status: 404, text: '' };
  }
}

async function buildUpgradeRegistry(): Promise<Record<string, string>> {
  const core010 = await readExample('core-release.json');
  const frontend010 = await readExample('frontend-release.json');

  const { security: _coreSec, ...core020Body } = JSON.parse(core010) as Record<string, unknown> & {
    security?: unknown;
  };
  core020Body.id = 'tpfwb-core-0.2.0';
  core020Body.version = '0.2.0';
  core020Body.minimumDirectUpgradeFrom = '0.1.0';
  core020Body.backend = {
    image: 'ghcr.io/humdek-unibe-ch/tpfwb-backend:0.2.0',
    digest: `sha256:${'1'.repeat(64)}`,
    phpVersion: '8.4',
  };
  core020Body.worker = {
    image: 'ghcr.io/humdek-unibe-ch/tpfwb-worker:0.2.0',
    digest: `sha256:${'2'.repeat(64)}`,
  };
  core020Body.scheduler = {
    image: 'ghcr.io/humdek-unibe-ch/tpfwb-scheduler:0.2.0',
    digest: `sha256:${'3'.repeat(64)}`,
  };
  core020Body.frontendCompatibility = { requiredFrontendRange: '>=0.2.0 <0.3.0' };
  core020Body.database = {
    migrationRange: 'Version20260605081254..Version20260606090000',
    destructive: false,
    requiresBackup: true,
    manualConfirmationRequired: false,
  };
  const core020 = JSON.stringify({ ...core020Body, security: sign(core020Body) });

  const { security: _feSec, ...fe020Body } = JSON.parse(frontend010) as Record<string, unknown> & {
    security?: unknown;
  };
  fe020Body.id = 'tpfwb-frontend-0.2.0';
  fe020Body.version = '0.2.0';
  fe020Body.image = 'ghcr.io/humdek-unibe-ch/tpfwb-frontend:0.2.0';
  fe020Body.backendCompatibility = { requiredCoreRange: '>=0.2.0 <0.3.0', requiredApiVersion: '0.1.0' };
  const fe020 = JSON.stringify({ ...fe020Body, security: sign(fe020Body) });

  const index = JSON.parse(await readExample('registry-index.json')) as {
    core: unknown[];
    frontend: unknown[];
    mobilePreview?: unknown[];
  };
  index.core.push({
    id: 'tpfwb-core-0.2.0',
    version: '0.2.0',
    channel: 'stable',
    releaseUrl: 'releases/core/tpfwb-core-0.2.0.json',
  });
  index.frontend.push({
    id: 'tpfwb-frontend-0.2.0',
    version: '0.2.0',
    channel: 'stable',
    releaseUrl: 'releases/frontend/tpfwb-frontend-0.2.0.json',
  });

  const previewBody: Record<string, unknown> = {
    kind: 'tpfwb-mobile-preview-release',
    id: 'tpfwb-mobile-preview-0.1.0',
    version: '0.1.0',
    channel: 'stable',
    image: 'ghcr.io/humdek-unibe-ch/tpfwb-mobile-preview:0.1.0',
    digest: `sha256:${'7'.repeat(64)}`,
    backendCompatibility: { requiredCoreRange: '>=0.1.0 <0.2.0', requiredApiVersion: '0.1.0' },
    mobileRendererVersion: '0.1.0',
    reactNativeVersion: '0.83.6',
    expoSdkVersion: '55.0.0',
    bundledPlugins: [],
  };
  index.mobilePreview = [
    {
      id: 'tpfwb-mobile-preview-0.1.0',
      version: '0.1.0',
      channel: 'stable',
      releaseUrl: 'releases/mobile-preview/tpfwb-mobile-preview-0.1.0.json',
    },
  ];

  return {
    'registry.json': JSON.stringify(index),
    'tpfwb-core-0.1.0.json': core010,
    'tpfwb-core-0.2.0.json': core020,
    'tpfwb-frontend-0.1.0.json': frontend010,
    'tpfwb-frontend-0.2.0.json': fe020,
    'tpfwb-mobile-preview-0.1.0.json': JSON.stringify({ ...previewBody, security: sign(previewBody) }),
  };
}

let root: string;
let trustedKeys: TrustedKeysFile;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tpfwb-update-recovery-'));
  trustedKeys = JSON.parse(await readExample('trusted-keys.json')) as TrustedKeysFile;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const STATUS = 'exec -T backend php bin/console tpfwb:maintenance --format=json';

async function makeDeps(): Promise<{ d: ActionDeps; runner: RecordingComposeRunner }> {
  const fetcher = new FixtureFetcher(await buildUpgradeRegistry());
  const digest = `sha256:${'a'.repeat(64)}`;
  const runner = new RecordingComposeRunner((args: string[]): ComposeResult => {
    const joined = args.join(' ');
    if (joined === STATUS) {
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
    if (joined.includes('mysqldump')) return { stdout: '-- dump\n', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  const d: ActionDeps = {
    root,
    managerVersion: '0.1.0',
    trustedKeys,
    runner,
    fetcher,
    resolveServiceDigests: async (images) => ({
      mysql: { image: images.mysql, digest },
      redis: { image: images.redis, digest },
      mercure: { image: images.mercure, digest },
    }),
    probeHealth: async () => [
      { service: 'backend', ok: true, detail: 'HTTP 200' },
      { service: 'frontend', ok: true, detail: 'HTTP 200' },
    ],
    resourceFacts: async (ports) => ({
      requiredPortsFree: ports.map((p) => ({ port: p, free: true })),
      diskBytesFree: 100 * 1024 * 1024 * 1024,
      memoryBytesTotal: 16 * 1024 * 1024 * 1024,
      cpuCount: 8,
      dockerAvailable: true,
      dockerComposeAvailable: true,
    }),
    now: () => '2026-06-09T08:00:00.000Z',
    sleep: async () => {},
    dbWaitDelayMs: 0,
    archiveVolume: async (_volumeName, outFile) => {
      await writeFile(outFile, 'archive-bytes');
    },
    removeVolumes: async () => {},
    extractVolume: async () => {},
    copyVolume: async () => {},
    importDatabase: async () => {},
  };
  return { d, runner };
}

async function installWebsite1(d: ActionDeps): Promise<void> {
  await serverInit(d, { serverId: 'srv-recovery', mode: 'production', letsencryptEmail: 'ops@example.ch' });
  await instanceInstall(d, {
    instanceId: INSTANCE,
    displayName: 'Website 1',
    mode: 'production',
    domain: 'website1.example.ch',
    registryUrl: REGISTRY_URL,
    version: '0.1.0',
    bringUp: true,
  });
}

function pausedJournal(): UpdateJournal {
  return {
    kind: 'update',
    phase: 'paused',
    enabledByUs: true,
    targetVersion: '0.2.0',
    startedAt: '2026-06-09T07:00:00.000Z',
  };
}

function replacingJournal(backupId: string): UpdateJournal {
  return {
    kind: 'update',
    phase: 'replacing',
    enabledByUs: true,
    targetVersion: '0.2.0',
    backupId,
    startedAt: '2026-06-09T07:00:00.000Z',
  };
}

async function writeJournal(journal: UpdateJournal): Promise<string> {
  const journalPath = instancePaths(INSTANCE, root).quiesceJournalPath;
  await writeJsonAtomic(journalPath, journal);
  return journalPath;
}

function startedAService(args: string[]): boolean {
  const joined = args.join(' ');
  return (
    args[0] === 'start' ||
    args[0] === 'up' ||
    joined.startsWith('up ') ||
    (args.includes('start') && (joined.includes('worker') || joined.includes('scheduler') || joined.includes('backend')))
  );
}

describe('update recovery after a cut-off core update', () => {
  it('reopens an instance whose update changed nothing', async () => {
    const { d, runner } = await makeDeps();
    await installWebsite1(d);
    const dir = instancePaths(INSTANCE, root).dir;

    const journalPath = await writeJournal(pausedJournal());
    let from = runner.calls.length;
    await instanceBackup(d, INSTANCE);
    let calls = runner.calls.slice(from).filter((c) => c.cwd === dir).map((c) => c.args.join(' '));
    expect(calls.some((c) => c.includes('tpfwb:maintenance') && c.includes('--disable'))).toBe(true);
    expect(calls.some((c) => c.includes('start') && c.includes('worker') && c.includes('scheduler'))).toBe(true);
    await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await writeJournal(pausedJournal());
    from = runner.calls.length;
    await instanceRepair(d, INSTANCE);
    calls = runner.calls.slice(from).filter((c) => c.cwd === dir).map((c) => c.args.join(' '));
    expect(calls.some((c) => c.includes('tpfwb:maintenance') && c.includes('--disable'))).toBe(true);
    expect(calls.some((c) => c.includes('start') && c.includes('worker') && c.includes('scheduler'))).toBe(true);
    await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a half-updated instance closed', async () => {
    const { d, runner } = await makeDeps();
    await installWebsite1(d);
    const journalPath = await writeJournal(replacingJournal(BACKUP_ID));
    const dir = instancePaths(INSTANCE, root).dir;

    const refuse = async (run: () => Promise<unknown>): Promise<void> => {
      const from = runner.calls.length;
      await expect(run()).rejects.toThrow(BACKUP_ID);
      const later = runner.calls.slice(from);
      expect(later.some((c) => c.cwd === dir && startedAService(c.args))).toBe(false);
      expect(await readFile(journalPath, 'utf8')).toContain('"phase": "replacing"');
    };

    await refuse(() => instanceBackup(d, INSTANCE));
    await refuse(() => instanceRepair(d, INSTANCE));
    await refuse(() => instanceRepair(d, INSTANCE, { force: true }));
    await refuse(() => instanceUpdate(d, INSTANCE, { target: 'latest' }));
  });

  it('a restore opens a half-updated instance', async () => {
    const { d, runner } = await makeDeps();
    await installWebsite1(d);
    const backup = await instanceBackup(d, INSTANCE);
    const journalPath = await writeJournal(replacingJournal(backup.backupId));
    const dir = instancePaths(INSTANCE, root).dir;
    const from = runner.calls.length;

    const res = await instanceRestore(d, INSTANCE, backup.backupId, { mode: 'same_instance', apply: true });
    expect(res.executed).toBe(true);

    const calls = runner.calls.slice(from).filter((c) => c.cwd === dir).map((c) => c.args.join(' '));
    const upAt = calls.findIndex((c) => c === 'up -d' || c.startsWith('up -d'));
    const disableAt = calls.findIndex((c, i) => i > upAt && c.includes('tpfwb:maintenance') && c.includes('--disable'));
    expect(upAt).toBeGreaterThanOrEqual(0);
    expect(disableAt).toBeGreaterThan(upAt);
    await expect(readFile(journalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a second manager cannot touch a running update', async () => {
    const { d, runner } = await makeDeps();
    await installWebsite1(d);
    const locks = new InstanceLocks(root);
    const held = await locks.acquire(INSTANCE, 'op-live-update');
    const from = runner.calls.length;

    await expect(instanceBackup(d, INSTANCE)).rejects.toThrow(/busy|live operation|--force cannot undo a live/i);
    await expect(instanceRepair(d, INSTANCE, { force: true })).rejects.toThrow(
      /busy|live operation|--force cannot undo a live/i,
    );
    expect(runner.calls.slice(from)).toEqual([]);

    await held.release();
  });
});
