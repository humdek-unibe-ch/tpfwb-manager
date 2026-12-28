# Update an instance

Audience: Server operators
Status: Active
Applies to: `tpfwb-manager` (manager tool `0.1.0+`)
Last verified: 2026-12-24
Source of truth: `apps/cli/src/commands/instance.ts`, `packages/core/src/update/execute.ts`, `packages/resolver/src/core.ts`, `packages/app-actions/src/actions/update.ts`, `packages/app-actions/src/actions/backup.ts`

Updates are **backup-first** and **rollback-on-failure**. The manager resolves a
compatible target version (honouring security advisories and core ⇄ frontend ⇄
plugin compatibility), runs a preflight, and only then applies the change.

## 1. Preview the update (dry run)

Always start with a dry run. It shows the resolved plan and the preflight; it
changes nothing.

```bash
tpfwb-manager instance update website1 --dry-run
```

Optionally target a specific channel/version:

```bash
tpfwb-manager instance update website1 --dry-run --channel stable --version latest
```

Read the preflight output:

- **ok** — safe to apply.
- **warning** — apply with care; read the reasons.
- **blocked** — do not apply; the reasons explain what to fix first (for example
  an incompatible plugin or an open advisory).

## 2. Apply the update

```bash
tpfwb-manager instance update website1
```

The execution is reported step by step. The manager holds the instance lock
from the first step to the last. It:

1. Puts the site in **maintenance** and stops `worker` and `scheduler`. A plugin
   install or job that is running may finish first, for up to 16 minutes.
2. Takes a fresh **backup** while those writers stay paused, so no write can
   land between the dump and the end of the update. If the backup fails, the
   writers start again, maintenance is cleared, and nothing has changed.
3. Snapshots the current compose, `.env`, manifest and lock.
4. Pulls the signed target images, writes the new compose file, stops the
   frontend, starts the private services, puts maintenance on the new backend,
   then brings the whole stack up.
5. Runs migrations, re-installs the plugins, health-checks, then clears
   maintenance.
6. On any failure after the snapshot, **rolls back** to the pre-update state
   and reports `ROLLED BACK`.

Between the backup and the end of the update the frontend stays the only way
in, and it stays down until the new backend already has maintenance on. No
request is accepted in that window.

### Destructive migrations

If the target carries a migration flagged as destructive, the update is blocked
until you explicitly accept the risk:

```bash
tpfwb-manager instance update website1 --accept-migration-risk
```

Take a manual backup and read the release notes before using this flag.

## 3. Verify

```bash
tpfwb-manager instance health website1
```

## Frontend-only updates

The frontend is released on its own cadence in the registry. An instance that is
already on the newest **core** can still have a newer compatible **frontend**
(for example core `0.1.4` with frontend `0.1.5`, while the registry already ships
frontend `0.1.7` for that core). A normal `instance update` reports the core as
up to date and, when so, automatically offers the frontend-only update; you can
also run it explicitly.

This is the **lightweight** path. The frontend is stateless, so the manager:

- pulls **only** the frontend image and recreates **only** the frontend
  container (`--no-deps`),
- takes a config snapshot (not a full database backup),
- runs **no** database migration and needs **no** maintenance window,
- leaves the core stack and every volume untouched,
- health-checks and **rolls back** the frontend on failure.

```bash
# Preview (pure read): resolves the newest compatible frontend.
tpfwb-manager instance update-frontend website1 --dry-run

# Apply (optionally pin a version / pick a channel):
tpfwb-manager instance update-frontend website1
tpfwb-manager instance update-frontend website1 --version 0.1.7
tpfwb-manager instance update-frontend website1 --channel beta
```

The resolver refuses a downgrade or any frontend whose `requiredCoreRange` does
not include the instance's current core, and honours security advisories. In the
GUI, use **Update frontend…** on the instance detail page (dry-run first, then
execute). A frontend-only update can also be requested from the CMS (it records a
`kind: frontend` operation the manager drains — see below).

## Mobile-preview updates

The **mobile preview** (`tpfwb-mobile-preview`) is an independently versioned
service, **provisioned by default with every install**, that lets a CMS admin
preview a page as it renders in the Expo mobile app, embedded in the page editor.
`instance install` resolves the newest core-compatible preview and bakes the
service into the instance automatically; because the preview is auxiliary, an
install where the registry has **no** compatible preview yet still succeeds (the
stack simply lands without it — add it later, see "Enabling the preview" below).
It is released on its own cadence in the registry (release kind
`tpfwb-mobile-preview-release`, listed under `registry.json#mobilePreview[]`)
and updated with the same **lightweight** path as the frontend — it is stateless,
so the manager:

- pulls **only** the mobile-preview image, then runs `docker compose up -d` so
  the backend rereads the stamped `TPFWB_MOBILE_PREVIEW_VERSION`,
- takes a config snapshot (not a full database backup),
- runs **no** database migration and needs **no** maintenance window,
- leaves the core/backend image, the frontend image, and every volume untouched,
- health-checks (`/healthz`) and **rolls back** on failure.

```bash
# Preview (pure read): resolves the newest compatible mobile-preview image.
tpfwb-manager instance update-mobile-preview website1 --dry-run

# Apply (optionally pin a version / pick a channel):
tpfwb-manager instance update-mobile-preview website1
tpfwb-manager instance update-mobile-preview website1 --version 0.2.1
tpfwb-manager instance update-mobile-preview website1 --channel beta
```

The resolver picks a mobile-preview image whose `release-manifest.json`
`supports.core` includes the instance's current core (same `pickServiceForCore`
logic as the scheduler/worker services), refuses a downgrade, and honours
security advisories. The backend stays **private**: the manager wires the
preview's in-container proxy to the backend over the internal Docker network.
Production adds a Traefik `Host(...) && PathPrefix(/mobile-preview)` route; local
mode uses the frontend's server-side `/mobile-preview/*` rewrite to reach the
same container. No extra public preview or backend port is opened.

**Enabling the preview on an existing instance.** New installs provision the
preview automatically, so most instances already have it. For one that does not —
installed before any compatible image was published, or one where the service was
removed — `update-mobile-preview` doubles as the **enable/bootstrap** path: it
resolves the newest compatible image and **creates** the container (no separate
"install preview" command). If nothing compatible is published yet, the dry run
reports a clear `blocked` plan ("installs automatically once one is available")
instead of a misleading "up to date", so you know it will land on its own once a
compatible release exists.

### Plugin mobile-compatibility gate

The dry run also runs a **dual-axis plugin gate** for every plugin installed on
the instance, comparing each plugin's manifest against the candidate image:

- **blocked** — a plugin's `compatibility.mobile` range excludes the image's
  advertised `mobileRendererVersion` (or its `reactNative` / `expoSdk` runtime
  axis is incompatible). The update is **refused** until you pick a compatible
  image or update the plugin.
- **warning** — the plugin is compatible but **not bundled** in the image, or its
  declared range drifts from the bundle. The plugin still works via the preview's
  **open-on-web** fallback (a deep-link to the web frontend); native rendering is
  unavailable for it.
- **info** — a web-only plugin that declares no `compatibility.mobile` axis; it is
  irrelevant to the mobile preview.

In the GUI, use **Update mobile preview…** on the instance detail page; the
dialog lists each plugin's evaluation and disables **Execute** while any plugin is
`blocked`. A mobile-preview update can also be requested from the CMS (it records
a `kind: mobile-preview` operation the manager drains — see below).

### Preview environment variables (version stamp + panel origin)

The preview is wired into the instance `.env` through two keys (generated by
`@tpfwb/manager-docker` `buildInstanceEnv`):

| Env var | Who sets it | Purpose |
|---------|-------------|---------|
| `TPFWB_MOBILE_PREVIEW_VERSION` | **Manager** — re-asserted on every install/update; operators **cannot** override it | The version of the provisioned `tpfwb-mobile-preview` image. The CMS **System Maintenance → Mobile preview** row reads it (an unstamped value renders as a **"Not installed"** badge). Mirrors `TPFWB_FRONTEND_VERSION`. |
| `NEXT_PUBLIC_MOBILE_PREVIEW_ORIGIN` | Manager (default `/mobile-preview`), **operator-overridable** | Where the page-editor **Mobile preview** panel embeds the iframe. The same-origin path is routed by Traefik in production and proxied by Next.js in local mode. Deliberately **not** manager-locked so a developer can repoint it at a live Expo dev server for fast refresh. |

You never set `TPFWB_MOBILE_PREVIEW_VERSION` by hand on a managed instance —
it is stamped automatically by install / update / recreate / address-change
(sourced from the instance manifest's `versions.mobilePreview`). A
mobile-preview update refreshes the env-reading backend container after the
preview image swap, so the CMS row reports the new version immediately instead of
waiting for a later core/frontend update to restart Symfony.

**Dev / source checkout (no manager).** A bare `composer` / `npm run dev` checkout
has no manager to stamp these:

- the System-Maintenance **Mobile preview** row reads `TPFWB_MOBILE_PREVIEW_VERSION`
  from your backend `.env` if you set it (otherwise it shows **"Not installed"**);
- the page-editor panel **auto-resolves with zero config** — it embeds an installed
  image at `/mobile-preview` when one answers `version.json`, else (in dev) falls
  back to the Expo dev server at `http://localhost:8081` for **live-reload**. Set
  `NEXT_PUBLIC_MOBILE_PREVIEW_ORIGIN` in the frontend `.env` to force a specific
  origin. Full precedence: frontend `docs/developer/mobile-preview-panel.md`.

## CMS-requested updates (instance-scoped)

The CMS never controls Docker. When an instance requests an update from its admin
UI, it records an **instance-scoped** operation; the manager claims and executes
it. The wiring is automatic:

- The per-instance `TPFWB_MANAGER_TOKEN` is **generated at install** and
  injected into the instance's backend via its secrets env. A secrets.env
  without a non-empty token is refused.
- The default transport **execs into the backend container** (no published
  port, no URL to configure); the container's own token authenticates the call.
- While the **persistent web UI** is running, a background poller drains
  pending operations for all instances (default every 15 s,
  `TPFWB_MANAGER_CMS_POLL_SECONDS` overrides; see
  [GUI instance management](gui-instance-management.md)). Each run is
  journaled and visible in the GUI operation history.

To drain manually, or on a headless schedule (one run drains every pending
operation for that instance, then exits):

```bash
tpfwb-manager instance process-operations website1

# resident, supervised loop:
tpfwb-manager instance process-operations website1 --watch --interval 15

# advanced: a remote/HTTP backend instead of the exec transport
tpfwb-manager instance process-operations website1 \
  --backend-url http://127.0.0.1:PORT --token "$TPFWB_MANAGER_TOKEN"
```

- The backend never trusts a browser-provided `instanceId`; cross-instance
  attempts are denied and logged.
- For headless servers without the resident GUI, wire a supervised trigger per
  instance — see [`deploy/`](../../deploy/README.md) for the ready-made systemd
  template unit (`--watch`) and cron example, and
  [operations-runbook](operations-runbook.md) ("Scheduling the update-operations
  loop").
- The CMS System page shows the **manager loop** health component ("last seen")
  and warns when a request sits on `requested` too long — that means no drain
  loop is running; start the persistent UI or the systemd unit.

## If an update fails

- A failed update **rolls back** automatically; the instance keeps running on the
  previous version. Re-run the dry run to see why.
- If the instance is unhealthy after a manual change, see
  [safe mode & recovery](safe-mode-and-recovery.md) and
  [backup & restore](backup-restore.md).

## If the manager dies during an update

The update writes `quiesce.json` in the instance folder while the site is
closed.

- Stopped **before** the new version was put in place (`phase`: `paused`):
  the next `tpfwb-manager instance backup <id>` or
  `tpfwb-manager instance repair <id>` opens the site again.
- Stopped **after** the new version was put in place (`phase`: `replacing`):
  the site stays closed, because the database may be half changed. Backup,
  repair and a new update refuse and name the backup to restore:

```bash
tpfwb-manager instance restore website1 <backupId> --apply
```

See
[troubleshooting](troubleshooting.md#the-manager-died-during-an-update-and-the-site-is-still-closed).
