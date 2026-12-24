# Manage instances from the GUI

Audience: Server operators
Status: Active
Applies to: `tpfwb-manager` (manager tool `1.4.7+`)
Last verified: 2026-12-23
Source of truth: `packages/docker/src/env.ts`, `apps/web/src/server.ts`, `apps/web/src/instances.ts`, `apps/web/src/jobs.ts`, `apps/web/src/instances/adapter.ts`, `apps/web/src/poller.ts`, `apps/web/src/ui/features/manager/`, `apps/web/src/ui/lib/manager-events.ts`

The web UI is **one operations console** that manages the full instance
lifecycle from the browser: list and inspect instances, run health checks,
browse backups, preview updates, and execute create / update / backup /
restore / clone / change-address / disable / enable / remove / outbound-mail
changes — with every action journaled and visible as a **live log** in the GUI.

The console uses the same **admin-shell layout** as the TPF Workbench CMS admin
UI: your **instances live in the left sidebar** (with live status dots and
their domain/port), the **center** shows the dashboard or the selected
instance's workspace, and the header carries the signed-in operator and the
**Sign out** action. Environment checks (Docker, internet, registry,
resources) **run automatically** when the dashboard loads — nothing stays
"Pending" waiting for a click, and any check can be re-run on demand.

There is no separate "bootstrap" UI anymore: a fresh state folder starts the
same console, asks you to **create the first operator account** in the
browser (localhost-only), and then opens the guided **create-instance
wizard** automatically because no instances exist yet. The first install
also initializes the server (shared proxy + inventory) as part of the same
flow.

## Security model (read this first)

- The BFF binds to **`127.0.0.1`** only. Do **not** expose it to the internet —
  reach it over an **SSH tunnel**:

```bash
ssh -L 8765:127.0.0.1:8765 you@your-server
# then open http://127.0.0.1:8765
```

- Every API call requires an authenticated **operator session**; all
  state-changing requests carry a CSRF token. Create operators with
  `tpfwb-manager admin create` (see [security hardening](security-hardening.md)).
- Long-running actions run through a file-backed **operation journal**
  (`<root>/manager/operations/<opId>.json`) with **redacted** log lines —
  secrets and passwords never enter the journal.
- Every action is appended to the **audit log** (`<root>/manager/audit.jsonl`):
  operator, action, instance id, operation id, result.
- A **per-instance lock** (`<root>/manager/locks/`) allows one mutating
  operation per instance at a time. A second attempt returns
  `409 Conflict` — wait for the running operation to finish.
- Destructive actions (restore, full delete) require a **typed confirmation**
  in the dialog; a full delete never has a bare one-click path.

## Start the management UI

```bash
# on the server (or via the tpfwb wrapper: ./tpfwb.sh up   — background
#                                        ./tpfwb.sh web  — foreground)
tpfwb-manager web
# TPF Workbench Manager console (vX.Y.Z): http://127.0.0.1:8765
```

**First run:** no operator accounts exist yet — the browser shows a one-time
**"Create the operator account"** screen (only reachable from localhost and
only while zero operators exist). Pick the e-mail + password there; you are
signed in immediately afterwards. The same account can also be created from
the CLI instead:

```bash
tpfwb-manager admin create --email you@example.org --roles server_owner
# Created operator you@example.org [server_owner].
# Generated password (shown once, store it now): <generated>
```

Omitting `--password` generates a strong password and prints it exactly once
(same convention as the install's admin password). Every later start goes
straight to the sign-in page. The console shows the environment checks,
manager version + self-update status, and the **Instances** section.

## What each page does

- **Dashboard** — environment status (auto-run checks), the instance
  inventory table, the manager's own version + self-update status, and the
  CLI-only diagnostics. The overview metrics show active/broken instance
  counts at a glance.
- **Sidebar** — every instance with a live status dot (`active` /
  `disabled` / `broken`, plus "operation running"); click one to open its
  workspace in the center. The list reflects the **inventory/manifest state
  only** — it does not poll containers, so it stays instant with many
  instances. A `broken` instance (for example a missing manifest) shows the
  reason instead of crashing — repair it with
  `tpfwb-manager instance repair <id>` (see
  [safe mode & recovery](safe-mode-and-recovery.md)).
- **Instance workspace** — manifest summary, a **Components & versions** card
  (the resolved core / frontend / scheduler / worker versions and the exact
  container images this instance runs, read from the instance manifest), an
  **Installed plugins** card (each plugin with its installed version), the
  **backups list** (id, date, size, versions metadata), the operation history
  (paginated), and a **Run health check** button (backend + frontend +
  per-service container checks). Health is checked on demand when you click the
  button; nothing polls the containers in the background.
- **Create (step wizard)** — the **New instance** button opens a guided
  full-page wizard; it also opens **automatically** when the server has no
  instances yet. Steps: **Welcome** → **Preflight** (Docker, internet,
  registry, resources — auto-run, re-runnable) → **Basics** (name, id, admin
  account, optional **outbound-mail SMTP DSN**) → **Address** (production
  domain or local port; the **first** production install also asks for the
  Let's Encrypt e-mail used to bootstrap the shared proxy) → **Release**
  (version picked from the **verified registry dropdown** — never typed by
  hand) → **Review & install**. The install then shows a **live step
  checklist** (resolve & verify release → generate configuration & secrets →
  pull images & start services → wait for the database → run migrations →
  create the first admin → install plugins → warm caches → health checks)
  driven by the real journaled operation phase, with the **full journaled
  log streaming underneath**; when it finishes you can open the new instance
  directly. The generated admin password is **never shown in the browser**
  and never enters the journal log or state files: provisioning writes it to
  a restricted `0600` file on the server
  (`<root>/instances/<id>/secrets/admin_password`) and the operation result
  shows that file's path. Read it over SSH once, then remove it:

  ```bash
  ssh you@server
  cat /opt/tpfwb/instances/<id>/secrets/admin_password   # path shown in the operation result
  rm /opt/tpfwb/instances/<id>/secrets/admin_password    # optional, after the first login
  ```
- **Update** — always runs a **dry-run first** (resolved plan + preflight:
  ok / warning / blocked, with reasons). The target version comes from the
  **registry dropdown** ("latest" or a pinned release). Executing asks for
  explicit confirmation flags when the plan carries migration risk.
- **Update frontend…** — a **frontend-only** update for instances already on the
  newest core that have a newer compatible frontend in the registry. Dry-run
  first, then execute; it swaps **only** the frontend container (no database
  migration, no full backup, no maintenance window) and rolls the frontend back
  on failure. See [update.md](update.md#frontend-only-updates).
- **Backups** — create a backup, or restore one. A restore takes an
  **automatic pre-restore backup first**, so the pre-restore state stays
  recoverable. When the site is still closed after an update that stopped
  while replacing the version, the restore skips that extra backup: the update
  already made one, and a new backup would refuse. By default a backup is
  **consistent**: the site is in maintenance mode and worker + scheduler pause
  while it runs. Tick **Online (no downtime)** to skip that; an upload during
  the backup can then leave the files and the database slightly apart (see
  [backup & restore](backup-restore.md#what-is-in-a-backup-and-downtime)). The
  backup file stays on the server (the GUI shows the path;
  there is no browser download). Each backup carries an **origin badge**
  (manual / scheduled / pre-update / pre-restore), and the **schedule card**
  manages the automatic nightly backup: enable toggle, time, GFS retention
  slots, last/next run with the last result, current total size and the
  projected steady-state footprint — see
  [scheduled backups](scheduled-backups.md). While the console is running,
  its scheduler loop takes due backups automatically.
- **Clone** — copy an instance to a new id. The target address follows the
  source's mode: **production sources get a new domain, local sources get a
  new localhost port**. Clones always get **fresh secrets**; credentials are
  never copied.
- **Change address** — move a production instance to a **new domain** or a
  local instance to a **new port**, directly from the manager; the instance
  restarts automatically to apply it. See
  [Domains, DNS and local ports](domains-and-ports.md) for the DNS
  checklist and the CLI equivalent (`tpfwb-manager instance set-address`).
- **Outbound e-mail (Email… button)** — view or change the instance's SMTP
  configuration (`MAILER_DSN`). Set a real SMTP relay
  (`smtp://user:pass@mail.example.org:587`) or clear the override to fall
  back to the bundled Mailpit; the instance restarts to apply it.
  Credentials are **redacted** everywhere the DSN is displayed. CLI
  equivalent: `tpfwb-manager instance mailer <id> [--set <dsn>|--clear]`.
- **Environment (Environment… button)** — view and edit the instance's
  **non-secret** runtime configuration (`.env`). Tune editable values such as
  `JWT_TOKEN_TTL`, `FRONTEND_BASE_URL`, `CORS_ALLOW_ORIGIN` and `APP_DEBUG`, or
  add your own custom variables. Edits are saved as **overrides on the instance
  manifest**, so they survive future updates, clones and address changes (they
  are re-applied to the regenerated `.env`). Manager-owned structural keys
  (instance id, internal Docker URLs, JWT key paths, plugin trust, version
  stamps, `CACHE_PREFIX_SEED` (the Redis cache prefix, always the instance id)
  and `SCHEDULED_JOBS_LIMIT` (how many due jobs one scheduler run may take,
  default `50`)) are shown **read-only**, and `MAILER_DSN` is read-only here on
  purpose — a real SMTP DSN can carry credentials, so configure it through the
  **Email** dialog (it is stored in the restricted `secrets.env`, never the
  plain `.env`).
  The editor never displays secrets. Applying recreates the containers. CLI
  equivalent: `tpfwb-manager instance env <id> [--set KEY=VALUE …] [--unset KEY …]`.
  The **login brute-force limits** are editable here too:
  `AUTH_LOGIN_MAX_ATTEMPTS` / `AUTH_LOGIN_WINDOW` (failed logins per account,
  default `15` per `15minutes`), `AUTH_2FA_MAX_ATTEMPTS` / `AUTH_2FA_WINDOW`
  (wrong 2FA codes, default `15` per `15minutes`) and
  `AUTH_RECOVERY_MAX_REQUESTS` / `AUTH_RECOVERY_WINDOW` (password-reset emails
  per account, default `3` per `1hour`), and the per-visitor-address limits
  `AUTH_IP_MAX_ATTEMPTS` / `AUTH_IP_WINDOW` (default `100` per `15minutes`) and
  `AUTH_RECOVERY_IP_MAX_REQUESTS` / `AUTH_RECOVERY_IP_WINDOW` (default `20` per
  `1hour`), which count only when the backend sees the visitor's address.
  Registrations have the same two limits: `AUTH_REGISTER_MAX_REQUESTS` /
  `AUTH_REGISTER_WINDOW` per email (default `5` per `1hour`) and
  `AUTH_REGISTER_IP_MAX_REQUESTS` / `AUTH_REGISTER_IP_WINDOW` per visitor
  address (default `100` per `1hour`). Write
  windows without spaces (`30minutes`, `2hours`).
  `SCHEDULED_JOBS_CONCURRENCY` is refused unless it is a whole number from 1 to
  32; a refused save leaves `.env` unchanged.
  `SYMFONY_TRUSTED_PROXIES` is editable here too: it lists the addresses Symfony
  trusts as proxies (default
  `127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`, the private ranges).
  The backend is reached only through the instance network, where the frontend
  BFF and the mobile preview proxy forward the visitor address as
  `X-Forwarded-For`. Trusting those ranges lets the per-address sign-in limit
  see the visitor. The backend publishes no port, so nothing outside the
  instance network reaches it. An operator who puts another proxy in front
  of the instance can set a tighter or different range here.
  `SYMFONY_TRUSTED_HOSTS` is editable here too: it is the regular expression
  Symfony matches against the request `Host`. A production instance writes
  `^(backend|localhost|127\.0\.0\.1|<domain with escaped dots>)$`; a local
  instance writes `^(backend|localhost|127\.0\.0\.1)$`. The frontend BFF calls
  the backend as `http://backend`; in-container checks use `localhost` and
  `127.0.0.1`; a production instance is also reached by its public domain. An
  operator can override the value.
  The **scheduler loop** is editable too (manager 1.8.0 and later):
  `SCHEDULED_JOBS_TICK_SECONDS` (the longest pause between two checks for due
  jobs, default `60`) and `SCHEDULED_JOBS_CONCURRENCY` (how many due jobs run at
  the same time, a whole number from 1 to 32, default `4`). The per-run limit
  `SCHEDULED_JOBS_LIMIT` (default `50`) is manager-owned and is not editable
  here. `CACHE_PREFIX_SEED` is always the instance id, so two instances that
  share a Redis do not read each other's cache keys. A job that is due at
  once does not wait for the next check: it wakes the scheduler and starts
  within about two seconds. An instance installed before 1.8.0 still runs the
  old scheduler command, which ignores the concurrency, until its next core
  update or change of address replaces it (see
  [troubleshooting](troubleshooting.md)).
- **Logs (Logs… button)** — read a service's recent container logs (the running
  container's stdout/stderr — exactly what Symfony on the **backend** and
  Next.js on the **frontend** print on error) without SSHing into the server.
  Pick the service (backend, frontend, worker, scheduler, mysql, redis,
  mercure, mailpit) and how many lines to tail, then **Refresh** to re-read.
  Secrets are **redacted** before the logs leave the server. It is read-only, so
  it stays available even while an operation runs. These logs are the current
  container's, so they survive a restart but reset when the container is
  recreated by an update — take a **support bundle** for a portable point-in-time
  copy. CLI equivalent:
  `tpfwb-manager instance logs <id> [--service <svc>] [--tail <n>]`.
- **Disable / Enable (toggle button)** — the reversible lifecycle switch. When
  an instance is **active** the header shows **Disable…**: it stops the
  containers (`docker compose stop`) but keeps every volume, secret, upload,
  plugin and backup, marking the inventory `disabled` — the site goes offline
  but nothing is destroyed. When an instance is **disabled** (or
  `removed_keep_data`) the header instead shows **Enable**: it brings the
  instance back online (`docker compose up -d`, remounts composer-installed
  plugins, health-probes it) and marks it `active` again, so it returns exactly
  as it was. CLI equivalents: `tpfwb-manager instance remove <id> --mode disable`
  and `tpfwb-manager instance enable <id>`.
- **Remove** — two modes now that disable is its own toggle (above):
  `remove_containers_keep_data` and `full_delete` (requires typing
  `delete <id>`). CLI equivalent: `tpfwb-manager instance remove <id> --mode …`.
- **Operation log viewer** — every action (including CMS-requested updates
  drained in the background) appears in the operation history; clicking an
  operation shows a **step checklist** for its kind (e.g. update, backup,
  restore, clone, address/email/env change, restart) that advances with the
  real journaled phase, with the journaled **log lines streaming underneath**
  until it reaches a terminal state. The history table paginates once it grows
  past a page, and every status pill (instance status, operation status, backup
  origin, health service) shows its **full label** — nothing is clipped.

## Live updates (Server-Sent Events, no background polling)

The console is **event-driven**. After you sign in it opens a single
authenticated stream (`GET /api/events`) and refreshes the affected views — the
instance list, the instance workspace, the operation history and the live
operation log — **the instant** the backend journals a change (create, phase
advance, log line, success, failure). There is **no time-based background
polling**: an idle console makes no repeating requests.

A short **fallback poll** activates **only** while the stream is disconnected
(for per-operation views, only while an operation is still running) and **stops
the moment the stream reconnects**. On reconnect the console reconciles by
refreshing the manager-scoped queries once, so any change missed while the
stream was down is picked up immediately — you never need a manual full-page
refresh to see the current state. A browser without `EventSource` still works;
it just falls back to the short poll. Events carry only
id/kind/instance/status/phase/timestamps — never logs, results, or secrets.

## CMS-requested updates and plugin operations drain automatically

While the persistent UI is running, a background poller drains pending
CMS-requested operations for **all** inventory instances (default every 15
seconds, configurable via `TPFWB_MANAGER_CMS_POLL_SECONDS`; `0` disables). Each drain
run is journaled, so a CMS-triggered update shows up in the GUI operation
history like any other action. The poller shares the per-instance locks with
GUI actions, so a manual update and the CMS loop can never run concurrently
on the same instance.

The same poller finalizes **in-CMS plugin installs/updates/uninstalls**: the
CMS verifies and stages the plugin (managed install mode), and the manager
runs the composer step, finalizes the operation, and propagates the plugin
state to the worker and scheduler containers — installing a plugin from the
CMS admin UI completes end-to-end within a poll tick, no shell required.

A second background loop runs **scheduled backups**: instances with an enabled
backup schedule get their nightly backup + retention pruning while the console
is up (`TPFWB_MANAGER_BACKUP_SCHEDULER=0` disables the loop; it shares the same
per-instance locks, so it never overlaps another operation). See
[scheduled backups](scheduled-backups.md).

Headless servers without a resident GUI keep using the systemd/cron triggers
— see [update.md](update.md), [scheduled backups](scheduled-backups.md) and
[`deploy/`](../../deploy/README.md).

## API reference

All endpoints require a session (exceptions noted); non-GET requests require
the CSRF header. Long-running actions return `202 { operationId }`; the console
then follows the operation over the **`GET /api/events`** stream (falling back
to a short poll of `GET /api/operations/:id` only while the stream is down).

| Endpoint | Action |
| --- | --- |
| `POST /api/setup/operator` | One-time first-operator creation (localhost-only; rejected once any operator exists). |
| `GET /api/server/status` | Server initialized? instance count, manager version. |
| `POST /api/server/preflight` | Run the environment checks (Docker, internet, registry, resources). |
| `GET /api/instances` | List instances (inventory + manifest + status). |
| `POST /api/instances` | Create + provision an instance (first install also initializes the server). |
| `GET /api/instances/:id` | Instance detail. |
| `POST /api/instances/:id/health` | Run a health check (synchronous). |
| `GET /api/instances/:id/backups` | List backups (with origin). |
| `POST /api/instances/:id/backups` | Create a backup (`mode`: `maintenance` or `online`). |
| `POST /api/instances/:id/backups/:backupId/restore` | Pre-restore backup (skipped when a cut-off update already made one), then restore. |
| `GET /api/instances/:id/backup-schedule` | Schedule policy + last/next run + disk footprint. |
| `PUT /api/instances/:id/backup-schedule` | Update the schedule policy (validated server-side). |
| `POST /api/instances/:id/update/dry-run` | Resolve plan + preflight (synchronous). |
| `POST /api/instances/:id/update` | Execute an update. |
| `POST /api/instances/:id/frontend-update/dry-run` | Resolve the frontend-only plan (synchronous). |
| `POST /api/instances/:id/frontend-update` | Execute a frontend-only update. |
| `POST /api/instances/:id/clone` | Clone to a new instance (domain for production sources, port for local ones). |
| `POST /api/instances/:id/address` | Change the routed domain / local port; restarts the instance. |
| `GET /api/instances/:id/mailer` | Show the outbound-mail (SMTP) configuration (credentials redacted). |
| `POST /api/instances/:id/mailer` | Set or clear the SMTP DSN; restarts the instance. |
| `GET /api/instances/:id/env` | Show the effective non-secret environment (managed keys flagged read-only). |
| `POST /api/instances/:id/env` | Persist non-secret env overrides; restarts the instance. |
| `GET /api/instances/:id/logs?service=&tail=` | Recent (redacted) container logs for one service. |
| `POST /api/instances/:id/disable` | Stop containers, keep all data (reversible). |
| `POST /api/instances/:id/enable` | Bring a disabled / removed-keep-data instance back online. |
| `POST /api/instances/:id/remove` | Remove-keep-data / full-delete. |
| `GET /api/operations?instanceId=` | Operation history. |
| `GET /api/operations/:id` | One operation incl. journaled log lines. |
| `GET /api/events` | Authenticated Server-Sent-Events stream of operation changes (live console updates; no polling). |
| `GET /api/registry/versions?channel=` | Installable versions for the version dropdowns. |

## See also

- [Install](install.md) — first install (GUI wizard and CLI).
- [Update](update.md) — update plans, rollback, CMS-requested updates.
- [Domains, DNS and local ports](domains-and-ports.md) — DNS setup and
  changing an instance's address (GUI + CLI).
- [Backup & restore](backup-restore.md) · [Clone & remove](clone-remove.md) —
  the CLI equivalents of the GUI actions.
- [Security hardening](security-hardening.md) — operators, roles, tokens.
