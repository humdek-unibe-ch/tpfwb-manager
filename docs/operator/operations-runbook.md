# Operations runbook (end to end)

Audience: Server operators
Status: Active
Applies to: `tpfwb-manager` (manager tool `0.1.6+`, manages the TPF Workbench 0.x pre-release platform line)
Last verified: 2026-12-22
Source of truth: `apps/cli/src/commands/instance.ts`, `packages/app-actions/src/actions/backup.ts`, `packages/app-actions/src/actions/update.ts`, `apps/web/src/bin.ts`

This is the **single walkthrough** of the whole instance lifecycle, from an empty
server to day-to-day operation, updates, backups, and recovery. Each phase is a
short summary plus the commands you actually run; the deep detail lives in the
task runbook linked at the end of the phase.

If you just want a command, jump to the [quick reference](quick-reference.md).
If something is broken, jump to [troubleshooting](troubleshooting.md).

## The lifecycle

```text
 install ──▶ configure ──▶ operate ──▶ update ──▶ back up
   │            (once)       (daily)   (as needed) (scheduled)
   │                                                   │
   └──────────────── recover / troubleshoot ◀──────────┘
```

The hard rules that hold across every phase:

- `tpfwb-manager` is the **only** tool that talks to Docker. The CMS records
  instance-scoped requests; it never drives Docker itself.
- Releases are **signed** and pulled from the **one** official registry. Nothing
  is compiled on the server.
- Instance data (database, uploads, plugin artifacts, secrets, backups) lives in
  Docker volumes that **survive** updates and removals unless you run an
  explicit, confirmed full delete.

Everywhere below, `<root>` is the TPF Workbench root (default `/opt/tpfwb`,
override with `--root` or `TPFWB_ROOT`) and `website1` is an example instance
id.

## Phase 1 — Install

Bootstrap the server once (shared Traefik proxy + inventory), then install and
fully provision the first instance.

```bash
# 1. host preflight (disk, memory, CPU, ports 80/443, Docker + Compose)
tpfwb-manager doctor

# 2. bootstrap the server (once)
tpfwb-manager server init --server-id srv-001 --mode production --email ops@example.ch

# 3. install + provision an instance (DB → migrate → admin → plugins → caches → health)
tpfwb-manager instance install --id website1 --domain website1.example.ch \
  --registry https://humdek-unibe-ch.github.io/tpfwb-registry/ \
  --version latest --provision --admin-email ops@example.ch
```

The generated admin password is printed **once** and saved to the owner-only
file `<instance>/secrets/admin_password` — capture it now and delete the file
after your first sign-in. Prefer the **web console's create wizard** for a
guided first install (it also creates the operator account and initializes
the server on the way).

→ Detail: [install](install.md).

## Phase 2 — Configure (immediately after install)

Do the post-install tasks before going live: store the admin password, create
least-privilege operators, configure outbound mail
(`tpfwb-manager instance mailer <id> --set <dsn>` or the instance's **Email…**
action in the GUI), schedule backups, and (for CMS-driven updates) wire the
per-instance operation processor.

→ Detail: [post-install checklist](post-install-checklist.md) and
[security hardening](security-hardening.md).

## Phase 3 — Operate (daily)

Day-to-day is mostly observation. Check health and look at logs; change config
only through the manager.

```bash
tpfwb-manager instance list                 # what is installed + status
tpfwb-manager instance health website1      # backend + frontend probes
tpfwb-manager doctor                        # host resources / ports / Docker

# transient inspection / restart (read-only host access; not a config change)
docker compose -f <root>/instances/website1/compose.yaml ps
docker compose -f <root>/instances/website1/compose.yaml logs -f --tail=200
```

Admins also get an in-CMS view at **`/admin/system`** (version, aggregated
health, security advisories, maintenance/safe-mode state).

→ Detail: [quick reference](quick-reference.md).

## Phase 4 — Update

Always dry-run first; applying is backup-first, keeps the site closed from the
backup to the health check, and rolls back on failure.

```bash
tpfwb-manager instance update website1 --dry-run     # plan + preflight, no changes
tpfwb-manager instance update website1               # apply (auto backup + rollback)
tpfwb-manager instance health website1               # verify
```

For CMS-requested updates, the manager claims the instance-scoped operation. A
single run **drains every pending operation** for the instance, then exits. The
default transport execs into the backend container using the token generated at
install — no URL or token to configure:

```bash
tpfwb-manager instance process-operations website1
```

The same drain also finalizes **in-CMS plugin installs/updates/uninstalls**.
Production instances run the backend in `managed` plugin mode: the CMS admin
UI verifies the plugin signature and stages the artifacts, then parks the
operation for the operator — and on a managed server the manager *is* that
operator. The drain runs the composer step inside the backend container,
finalizes the operation (migrations, bundle registration, lock file), enables
new installs, snapshots the resulting composer state to the instance's plugin
volume, syncs the worker + scheduler containers from that snapshot, and
restarts the three Symfony services. The snapshot also makes plugins survive
container recreates and core updates: updates re-require every installed
plugin against the new core automatically, and address/mailer changes restore
the snapshot if the recreate dropped it.

### Scheduling the update-operations loop

A CMS-requested update only leaves `requested` until something drains it. Two
supported setups:

- **Web console (simplest)** — while `tpfwb-manager web` (wrapper: `./tpfwb.sh up`)
  runs, a background poller drains all inventory instances every 15 s
  (`TPFWB_MANAGER_CMS_POLL_SECONDS` overrides) and journals each run — see
  [GUI instance management](gui-instance-management.md).
- **Headless** — wire one of the supervised triggers shipped in
  [`deploy/`](../../deploy/README.md): **systemd (recommended)**,
  `tpfwb-manager-operations@<id>.service` running
  `process-operations <id> --watch` (`Restart=always`, drains every
  `--interval` seconds, default 15 s); or **cron**, a one-shot drain every
  minute per instance.

The manager token is per-instance, and server-side scope checks reject
cross-instance operations. The CMS System page shows the manager-loop health
("last seen") and warns when a request sits unprocessed.

→ Detail: [update](update.md).

## Phase 5 — Back up

Take a manual backup before every risky operation, and enable the nightly
schedule so every instance always has a recent automatic backup (GFS retention
keeps the set bounded; copy backups off-box). A manual backup is consistent: the
site is in maintenance mode and worker + scheduler pause while it runs (add
`--online` for no downtime; the nightly backup is online).

```bash
tpfwb-manager instance backup website1                       # checksummed, consistent backup
tpfwb-manager instance backup-schedule website1 --enable     # nightly + retention
tpfwb-manager instance restore website1 <backupId>           # validate + show plan
tpfwb-manager instance restore website1 <backupId> --apply   # restore in place
```

→ Detail: [backup & restore](backup-restore.md) and
[scheduled backups](scheduled-backups.md). Copying a live instance is in
[clone & remove](clone-remove.md).

## Phase 6 — Recover / troubleshoot

When an instance misbehaves: stabilise (safe mode if a plugin is suspect),
diagnose (`doctor`, `instance health`, support bundle), then roll back or
restore.

```bash
tpfwb-manager instance safe-mode enable website1    # boot with no plugins
tpfwb-manager instance support-bundle website1      # redacted diagnostics to share
tpfwb-manager instance safe-mode disable website1   # back to normal once healthy
```

→ Detail: [troubleshooting](troubleshooting.md) and
[safe mode & recovery](safe-mode-and-recovery.md).

## Decommission

Retiring an instance is a separate, deliberate action — `disable` (reversible),
`remove_containers_keep_data` (reversible), or a confirmed `full_delete`.

→ Detail: [clone & remove](clone-remove.md).

## See also

- [Quick reference](quick-reference.md) — the command cheat-sheet.
- [Troubleshooting](troubleshooting.md) — symptom → cause → fix.
- [Post-install checklist](post-install-checklist.md) — what to do right after install.
- [Security hardening](security-hardening.md) — the production posture.
