// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Canonical TypeScript contracts for the TPF Workbench distribution system.
 *
 * These mirror the shapes documented in
 * `tpfwb-backend/docs/archive/core-installation-and-distribution-plan.md`
 * and are the source of truth consumed by the manager packages. Where the
 * frontend/mobile also consume a shape, the matching type lives in
 * `@tpfwb/shared` and must stay in parity.
 */

export type ReleaseChannel = 'stable' | 'beta' | 'nightly' | 'test';
export type InstanceMode = 'production' | 'local';
export type TrustLevel = 'official' | 'reviewed' | 'untrusted';
export type AdvisorySeverity = 'low' | 'medium' | 'high' | 'critical';

/** Ed25519 detached-signature block shared by every signed registry payload. */
export interface SignatureBlock {
  signature: string;
  keyId: string;
  signedPayload?: string;
  signedPayloadSha256?: string;
}

// ---------------------------------------------------------------------------
// Server inventory (/opt/tpfwb/tpfwb.server.json)
// ---------------------------------------------------------------------------

export type InstanceStatus =
  | 'active'
  | 'disabled'
  | 'removed_keep_data'
  | 'installing'
  | 'updating'
  | 'error';

export interface InventoryInstanceEntry {
  instanceId: string;
  domain: string;
  path: string;
  composeProject: string;
  status: InstanceStatus;
}

export interface ServerInventory {
  inventoryVersion: number;
  serverId: string;
  manager: {
    name: string;
    repository: string;
    version: string;
  };
  proxy: {
    type: 'traefik';
    network: string;
    composePath: string;
  };
  instances: InventoryInstanceEntry[];
}

// ---------------------------------------------------------------------------
// Instance manifest (tpfwb.instance.json)
// ---------------------------------------------------------------------------

export interface InstanceVersions {
  tpfwb: string;
  backend: string;
  frontend: string;
  scheduler: string;
  worker: string;
  pluginApi: string;
  /**
   * Optional `tpfwb-mobile-preview` image version. Present only when the
   * instance opted into the in-browser mobile preview service; absent instances
   * simply do not run the extra container.
   */
  mobilePreview?: string;
}

export interface InstanceImages {
  backend: string;
  frontend: string;
  scheduler: string;
  worker: string;
  mysql: string;
  redis: string;
  mercure: string;
  /** Optional mobile-preview image ref (`ghcr.io/.../tpfwb-mobile-preview:x`). */
  mobilePreview?: string;
}

export interface InstanceRouting {
  publicFrontendUrl: string;
  browserApiPrefix: string;
  internalSymfonyUrl: string;
  symfonyApiPrefix: string;
}

export interface InstalledPlugin {
  id: string;
  version: string;
}

/**
 * GFS (grandfather-father-son) retention numbers for SCHEDULED backups.
 * Safety backups (pre_update/pre_restore) are pruned only by `maxAgeDays`;
 * manual backups are never auto-pruned.
 */
export interface BackupRetentionPolicy {
  /** Keep all scheduled backups from the most recent N distinct days. */
  daily: number;
  /** Keep the newest backup of the most recent N distinct Mondays. */
  weekly: number;
  /** Keep the newest backup of the most recent N distinct 1st-of-month days. */
  monthly: number;
  /** Hard cap: prunable backups older than this are always deleted. */
  maxAgeDays: number;
}

/** Per-instance nightly backup schedule (stored in the instance manifest). */
export interface BackupSchedulePolicy {
  enabled: boolean;
  /** Daily run time as `HH:MM` in the manager server's local time. */
  time: string;
  retention: BackupRetentionPolicy;
}

export interface InstanceManifest {
  manifestVersion: number;
  instanceId: string;
  displayName: string;
  domain: string;
  mode: InstanceMode;
  createdAt: string;
  updatedAt: string;
  registry: {
    id: string;
    url: string;
    channel: ReleaseChannel;
  };
  versions: InstanceVersions;
  images: InstanceImages;
  routing: InstanceRouting;
  installedPlugins: InstalledPlugin[];
  /** Operator-facing resource configuration (best-effort estimate inputs). */
  resources?: InstanceResourceConfig;
  /** Optional scheduled-backup policy; absent = no scheduled backups. */
  backupSchedule?: BackupSchedulePolicy;
  /**
   * Operator-set non-secret environment overrides, merged on top of the
   * generated `.env` every time it is regenerated (install/update/clone/
   * address change). Manager-controlled structural keys (instance id, internal
   * URLs, JWT key paths, plugin trust) are never stored here. Secrets are never
   * stored here either — they live in the restricted `secrets.env`.
   */
  envOverrides?: Record<string, string>;
}

export interface InstanceResourceConfig {
  memoryLimitMb?: number;
  cpuLimit?: number;
  diskWarnThresholdGb?: number;
  logMaxSizeMb?: number;
  logMaxFiles?: number;
}

// ---------------------------------------------------------------------------
// Instance lock file (tpfwb.lock.json)
// ---------------------------------------------------------------------------

export interface LockServiceEntry {
  image: string;
  digest: string;
}

export interface LockPluginEntry {
  version: string;
  artifactSha256: string;
  signature: string;
  keyId: string;
  compatibility: {
    core: string;
    pluginApi: string;
  };
}

export interface InstanceLock {
  lockfileVersion: number;
  generatedAt: string;
  operationId?: string;
  registry: {
    id: string;
    url: string;
    metadataSha256: string;
  };
  core: {
    version: string;
    backendImageDigest: string;
    frontendImageDigest: string;
    schedulerImageDigest: string;
    workerImageDigest: string;
    migrationVersion: string;
    pluginApiVersion: string;
    signedPayloadSha256: string;
    /**
     * The installed core's `frontendCompatibility.requiredFrontendRange`,
     * persisted at install/update time. This is the authoritative source for a
     * frontend-only update's "does the running core accept this frontend?" gate,
     * so the constraint is ALWAYS enforceable even when the core release has
     * since left the registry index. Required on every lock (no legacy soft
     * default).
     */
    requiredFrontendRange: string;
    /**
     * Pinned digest of the optional `tpfwb-mobile-preview` image. Present only
     * when the instance runs the mobile preview service. Additive + optional so
     * locks for instances without the preview stay valid.
     */
    mobilePreviewImageDigest?: string;
  };
  services: {
    mysql: LockServiceEntry;
    redis: LockServiceEntry;
    mercure: LockServiceEntry;
  };
  plugins: Record<string, LockPluginEntry>;
}

// ---------------------------------------------------------------------------
// Registry index + release metadata
// ---------------------------------------------------------------------------

export interface RegistryReleaseRef {
  id: string;
  version: string;
  channel: ReleaseChannel;
  releaseUrl: string;
  blocked?: boolean;
}

export interface RegistryIndex {
  schemaVersion: string;
  requiresManager: string;
  publishedAt: string;
  baseUrl: string;
  publisher: {
    name: string;
    url: string;
  };
  core: RegistryReleaseRef[];
  frontend: RegistryReleaseRef[];
  scheduler: RegistryReleaseRef[];
  worker: RegistryReleaseRef[];
  plugins: RegistryReleaseRef[];
  /**
   * `tpfwb-mobile-preview` release refs. Required (an empty array means no
   * preview releases are published). A missing field is refused.
   */
  mobilePreview: RegistryReleaseRef[];
  advisoriesUrl?: string;
  compatibilityUrl?: string;
  trustedKeysUrl?: string;
}

export interface DatabaseMigrationMetadata {
  migrationRange: string;
  destructive: boolean;
  requiresBackup: boolean;
  manualConfirmationRequired: boolean;
  minimumSafeRollbackPoint?: string;
  automaticRollback?: string;
}

export interface ImageRef {
  image: string;
  digest: string;
  phpVersion?: string;
}

export interface CoreRelease {
  kind: 'tpfwb-core-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  releasedAt: string;
  minimumDirectUpgradeFrom: string;
  pluginApiVersion: string;
  backend: ImageRef;
  worker: ImageRef;
  scheduler: ImageRef;
  frontendCompatibility: { requiredFrontendRange: string };
  database: DatabaseMigrationMetadata;
  runtime?: RuntimeServicePolicy;
  artifacts?: { sbom?: { url: string; sha256: string } };
  security: SignatureBlock;
  blocked?: boolean;
}

export interface FrontendRelease {
  kind: 'tpfwb-frontend-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  image: string;
  digest: string;
  builtFrom?: { nextStandalone: boolean; sharedPackageVersion: string };
  backendCompatibility: { requiredCoreRange: string; requiredApiVersion: string };
  security: SignatureBlock;
  blocked?: boolean;
}

/** Compatibility descriptor shared by core-coupled service releases. */
export interface ServiceBackendCompatibility {
  requiredCoreRange: string;
  /** Optional CMS API contract version; core-coupled services may omit it. */
  requiredApiVersion?: string;
}

/**
 * Scheduled-jobs runner release. Built from the same core source as the
 * backend but resolved/pinned as a first-class artifact so an instance can run
 * a distinct scheduler version.
 */
export interface SchedulerRelease {
  kind: 'tpfwb-scheduler-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  image: string;
  digest: string;
  builtFrom?: Record<string, unknown>;
  backendCompatibility: ServiceBackendCompatibility;
  security: SignatureBlock;
  blocked?: boolean;
}

/**
 * Messenger worker release. Built from the same core source as the backend but
 * resolved/pinned as a first-class artifact so an instance can run a distinct
 * worker version.
 */
export interface WorkerRelease {
  kind: 'tpfwb-worker-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  image: string;
  digest: string;
  builtFrom?: Record<string, unknown>;
  backendCompatibility: ServiceBackendCompatibility;
  security: SignatureBlock;
  blocked?: boolean;
}

export interface PluginRelease {
  kind: 'tpfwb-plugin-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  official: boolean;
  /**
   * `core` + `pluginApi` are always present; `mobile` is the additive,
   * optional mobile-renderer-contract range a plugin declares when it ships a
   * native mobile renderer. Absent = the plugin is web-only (it falls back to
   * the preview's "open on web" deep link rather than rendering natively).
   */
  compatibility: { core: string; pluginApi: string; mobile?: string; reactNative?: string; expoSdk?: string };
  dependencies?: { plugins: { id: string; range: string }[] };
  artifacts: { manifestUrl: string; archiveUrl: string; sha256: string };
  security: SignatureBlock;
  blocked?: boolean;
}

/**
 * One official plugin's mobile package baked into a `tpfwb-mobile-preview`
 * image. The curated set lets the manager tell an operator which plugins render
 * natively in the shared preview image (everything else falls back to the
 * in-preview "open on web" deep link).
 */
export interface BundledPluginRef {
  id: string;
  version: string;
  mobilePackage: string;
  mobilePackageVersion: string;
}

/**
 * `tpfwb-mobile-preview` release: the Expo **web export** image served behind
 * the CMS for in-browser mobile preview. Mirrors the frontend release shape
 * (`image` + `digest` + `backendCompatibility`) plus the mobile renderer
 * contract version and the curated bundled-plugin set. This is NOT the EAS app
 * binary (see the registry's design-only `tpfwb-mobile-release`).
 */
export interface MobilePreviewRelease {
  kind: 'tpfwb-mobile-preview-release';
  id: string;
  version: string;
  channel: ReleaseChannel;
  releasedAt?: string;
  image: string;
  digest: string;
  builtFrom?: Record<string, unknown>;
  backendCompatibility: ServiceBackendCompatibility;
  /**
   * Mobile renderer contract the image is built against (mirrors
   * `@tpfwb/shared` `MOBILE_RENDERER_VERSION`). A plugin's
   * `compatibility.mobile` range is checked against this to decide native vs
   * open-on-web rendering.
   */
  mobileRendererVersion: string;
  /** React Native version the preview image was built with. */
  reactNativeVersion?: string;
  /** Expo SDK version the preview image was built with. */
  expoSdkVersion?: string;
  /** Curated official-plugin packages baked into the image. */
  bundledPlugins: BundledPluginRef[];
  security: SignatureBlock;
  blocked?: boolean;
}

export interface RuntimeServiceRange {
  supportedVersions: string;
  minimumRequired?: string;
  recommendedVersion?: string;
  recommendedImage: string;
  recommendedDigest?: string;
  updateRequired?: boolean;
  majorUpgradeRequiresManualApproval?: boolean;
}

export interface RuntimeServicePolicy {
  php?: { backendImagePhpVersion: string };
  mysql: RuntimeServiceRange;
  redis: RuntimeServiceRange;
  mercure: RuntimeServiceRange;
  traefik?: RuntimeServiceRange;
}

// ---------------------------------------------------------------------------
// Compatibility + advisories
// ---------------------------------------------------------------------------

export interface CompatibilityRules {
  schemaVersion: string;
  rules: {
    tpfwb: string;
    runtime: RuntimeServicePolicy;
  }[];
}

export interface AdvisoryAffected {
  kind: 'core' | 'frontend' | 'plugin';
  id?: string;
  versions: string;
}

export interface SecurityAdvisory {
  id: string;
  severity: AdvisorySeverity;
  affected: AdvisoryAffected[];
  fixed: { kind: 'core' | 'frontend' | 'plugin'; id?: string; version: string }[];
  recommendedAction: string;
  blocked: boolean;
  detailsUrl?: string;
}

export interface AdvisoryFeed {
  schemaVersion: string;
  advisories: SecurityAdvisory[];
}

export interface TrustedKey {
  keyId: string;
  publicKey: string;
  algorithm: 'ed25519';
  status: 'active' | 'revoked';
}

export interface TrustedKeysFile {
  schemaVersion: string;
  keys: TrustedKey[];
}

/**
 * Formats the ACTIVE ed25519 trusted keys as the backend's
 * `TPFWB_PLUGIN_TRUSTED_KEYS` env value (`keyId=base64pubkey;…`), so a
 * manager-installed instance verifies plugin signatures against exactly the
 * keys the manager itself trusts. Revoked keys are excluded.
 */
export function formatTrustedKeysEnv(file: TrustedKeysFile): string {
  return file.keys
    .filter((k) => k.status === 'active' && k.algorithm === 'ed25519')
    .map((k) => `${k.keyId}=${k.publicKey}`)
    .join(';');
}

// ---------------------------------------------------------------------------
// Preflight / update plan
// ---------------------------------------------------------------------------

export type PreflightStatus = 'ok' | 'warning' | 'blocked';
export type CheckSeverity = 'info' | 'warning' | 'error';

export interface PreflightCheck {
  code: string;
  severity: CheckSeverity;
  message: string;
}

export interface PreflightOption {
  type: string;
  version?: string;
  label: string;
}

export interface UpdatePreflightResult {
  preflightVersion: number;
  status: PreflightStatus;
  instanceId: string;
  currentVersion: string;
  targetVersion: string;
  checks: PreflightCheck[];
  options: PreflightOption[];
  database: {
    destructive: boolean;
    requiresBackup: boolean;
    manualConfirmationRequired: boolean;
  };
  rollback: {
    automaticBeforeMigrations: boolean;
    automaticAfterDestructiveMigrations: boolean;
  };
}

// ---------------------------------------------------------------------------
// Backup manifest
// ---------------------------------------------------------------------------

/**
 * Why a backup exists. Drives retention: scheduled backups are pruned by the
 * GFS policy, safety backups (pre_update/pre_restore) only by max age, and
 * manual backups are never auto-pruned. Required on every backup manifest.
 */
export type BackupOrigin = 'manual' | 'scheduled' | 'pre_update' | 'pre_restore';

export interface BackupManifest {
  backupManifestVersion: number;
  backupId: string;
  instanceId: string;
  createdAt: string;
  mode: 'maintenance' | 'online';
  origin: BackupOrigin;
  tpfwbVersion: string;
  migrationVersion: string;
  plugins: InstalledPlugin[];
  includedAreas: string[];
  files: { path: string; sha256: string; bytes: number }[];
}

// ---------------------------------------------------------------------------
// Support bundle
// ---------------------------------------------------------------------------

export interface SupportBundleMeta {
  supportBundleVersion: number;
  instanceId: string;
  createdAt: string;
  managerVersion: string;
  schemaVersions: Record<string, number | string>;
  redactionApplied: true;
  contents: string[];
}

/**
 * On-disk journal a maintenance backup writes before it pauses writers.
 * A later run (next backup, or `instance repair`) undoes what it records when
 * the manager died mid-backup.
 */
export interface BackupQuiesceJournal {
  kind: 'backup';
  via: 'maintenance' | 'stop';
  enabledByUs: boolean;
  startedAt: string;
  operationId?: string;
}

/**
 * On-disk journal a core update writes while the instance is closed.
 * `paused`: nothing of the new version is in place yet; the next backup or
 * repair may reopen the site. `replacing`: the new version is in place and
 * the database may be half changed; the site stays closed until a restore.
 */
export interface UpdateJournal {
  kind: 'update';
  phase: 'paused' | 'replacing';
  enabledByUs: boolean;
  targetVersion: string;
  backupId?: string;
  startedAt: string;
  operationId?: string;
}

export type QuiesceJournal = BackupQuiesceJournal | UpdateJournal;

// ---------------------------------------------------------------------------
// CMS-facing system/version + update contracts
// ---------------------------------------------------------------------------

export interface SystemVersionResponse {
  instanceId: string;
  tpfwbVersion: string;
  backendVersion: string;
  frontendVersion: string;
  pluginApiVersion: string;
  databaseMigrationVersion: string;
  safeMode: boolean;
  maintenanceMode: boolean;
  installedPlugins: { id: string; version: string; compatible: boolean }[];
}

/**
 * Update approval request. `instanceId` is the *server-derived* instance
 * identity. The browser must never provide an arbitrary `instanceId`; the
 * backend/manager derives and verifies it from trusted configuration.
 */
export interface UpdateApprovalRequest {
  instanceId: string;
  targetVersion: string;
  preflightId: string;
  approvedByUserId: number;
  approvalToken: string;
  acceptedMigrationRisk: boolean;
}
