# Troubleshooting

Audience: Server operators
Status: Active
Applies to: `tpfwb-manager` (manager tool `0.1.6+`, manages the TPF Workbench 0.x pre-release platform line)
Last verified: 2026-12-24
Source of truth: `apps/cli/src/commands/instance.ts`, `packages/app-actions/src/actions/backup.ts`, `packages/app-actions/src/actions/update.ts`, `packages/core/src`, `packages/docker/src`, backend `src/EventListener`, `docker/Dockerfile`, `docker/scheduler/prod-entrypoint.sh`

Symptom-first triage. Start with the two diagnostics that cover most cases, then
jump to the matching section. For a plugin-broke-the-CMS situation go straight to
[safe mode & recovery](safe-mode-and-recovery.md); to hand a problem to support,
collect a [support bundle](support-bundle.md).

```bash
tpfwb-manager doctor                      # host: disk, memory, CPU, ports 80/443, Docker + Compose
tpfwb-manager instance health website1    # instance: backend + frontend probes
docker compose -f <root>/instances/website1/compose.yaml ps   # container states
```

`<root>` defaults to `/opt/tpfwb`. Replace `website1` with your instance id.

## An instance won't start / is unhealthy

1. **See which container is down or restarting:**

```bash
docker compose -f <root>/instances/website1/compose.yaml ps
docker compose -f <root>/instances/website1/compose.yaml logs --tail=200 backend
```

2. **Common causes by service:**

| Symptom in logs | Likely cause | Fix |
| --- | --- | --- |
| `mkdir /data/caddy/pki: permission denied` (backend/frontend) | Old image booted as non-root without writable `/data` `/config` | Update to a current image (`tpfwb-manager instance update`); the backend image pre-creates these as `www-data`. |
| `Unable to read the "/app/.env" environment file` (backend/worker/scheduler, install stops at `wait_db`) | Core images up to 0.1.2 bake no `/app/.env`, which Symfony requires on every boot | Fixed in manager >= 1.0.10: the instance compose bind-mounts the instance `.env` at `/app/.env`. Update the manager image and reinstall/re-run the install — it resumes where it stopped. |
| `SQLSTATE[HY000] [1045] Access denied for user 'tpfwb'@...` (install stops at `wait_db`) | The instance's `mysql_data` volume was initialised by an **earlier** install attempt with different generated secrets (MySQL only applies `MYSQL_USER`/`MYSQL_PASSWORD` the first time an empty volume initialises). Typical with a manager < 1.0.10 that regenerated secrets on retry, or after deleting the instance folder while keeping its volumes. | Retrying can never succeed; the manager (>= 1.0.11) detects this and stops after a few attempts with this remediation: remove the instance **including volumes** and reinstall — `tpfwb-manager instance remove <id> --mode full_delete --delete-volumes --confirm "delete <id>"` — or restore the original `secrets/secrets.env` if you still have it. Manager >= 1.0.10 reuses on-disk secrets on retry, so fresh installs no longer get into this state. |
| `table already exists` / `1050` on first boot | The worker created `messenger_messages` before migrations (fresh-provision race) | Harmless on current builds (idempotent create); re-run `instance install --provision` or the migrate step. |
| `mysql` unhealthy / connection refused | DB still starting, or volume problem | Wait for the healthcheck; check `logs mysql`; ensure the `mysql_data` volume exists. |
| backend up but `health` degraded | A dependency (Redis/Mercure/mailer) is down or not configured | See [Health reports a degraded component](#health-reports-a-degraded-component). |
| `volume-init` shows `Exited (0)` / `Completed` | **Not a fault.** It is a one-shot init container that chowns the data volumes for the Symfony user and then exits; the long-running services gate on its success. The manager's own health verdict ignores it. | Nothing to do — leave it. It re-runs (idempotently) on every `compose up`. |

3. **If it started failing right after a change you made by hand**, restore the
   pre-change backup: `tpfwb-manager instance restore website1 <backupId> --apply`
   (see [backup & restore](backup-restore.md)). A failed *update* already rolled
   back automatically.

## DNS does not resolve / wrong server

Production installs validate DNS. Symptoms: install warns or (with `--strict-dns`)
blocks; the site is unreachable or TLS never issues.

- Confirm the record points here: `dig +short website1.example.ch` should return
  this server's public IP.
- For a hard server-IP comparison, set `TPFWB_PUBLIC_IP` so the manager
  compares against it instead of guessing.
- DNS still propagating? Install without `--strict-dns` (it warns instead of
  blocking), finish setup, and verify once DNS lands. Re-check with
  `tpfwb-manager instance health website1`.

## TLS certificate not issued (HTTPS fails)

Certificates are issued by the shared Traefik proxy via Let's Encrypt.

- **The proxy must actually be running.** Check:
  `docker compose -f <root>/proxy/compose.yaml ps` — if it lists nothing, the
  proxy never started (e.g. a failed first bootstrap). Start it with
  `tpfwb-manager server start` (`1.5.3+`), then re-check. An installed-but-down
  proxy is the usual cause of `backend fetch failed` / `frontend unreachable`.
- **Ports 80 and 443 must be free and reachable** from the internet — `tpfwb-manager
  doctor` checks they are free locally; also confirm no upstream firewall blocks
  them. An existing Apache/nginx on 80/443 is the usual blocker — see
  [reverse proxy & Apache](reverse-proxy-and-apache.md).
- **DNS must resolve first** (see above) — Let's Encrypt validates over the
  domain.
- A bootstrap `--email` must have been provided to `server init` for production.
- Inspect the proxy logs without SSH: open the manager web console → **Server
  operations** → the **Reverse proxy (TLS & routing)** card → **View proxy logs**
  (filter by `acme` for certificate activity), or run `tpfwb-manager server logs`
  (`1.5.5+`). The raw command is still
  `docker compose -f <root>/proxy/compose.yaml logs --tail=200`.
- Let's Encrypt rate-limits repeated failures; fix DNS/ports first, then retry
  rather than looping.

## Every domain returns "404 page not found" (proxy can't see containers)

The instances are healthy and correctly labelled, but every hostname (and the
ACME/TLS challenge) returns a Traefik `404 page not found`. This is the
**Docker Engine 29+ × old-Traefik** incompatibility:

- Docker Engine 29 raised the daemon's *minimum* API version to **1.44**.
  Traefik **before v3.6.1** hardcoded Docker API **1.24** in its Docker provider,
  so on Engine 29+ it fails every poll (`client version 1.24 is too old. Minimum
  supported API version is 1.44`), discovers **no containers**, has zero routers,
  and 404s everything.
- **Fix:** update the manager to **`1.5.5+`** (the shared proxy now pins
  `traefik:v3.7.5`, which auto-negotiates the Docker API), then recreate the
  proxy once: `tpfwb-manager server start`. Verify with
  `tpfwb-manager server logs` (or the GUI **View proxy logs**) — the "client version
  1.24 is too old" lines stop and routers appear.
- Setting `DOCKER_API_VERSION` does **not** help — Traefik ignores it; the image
  version is the fix.

## Ports 80/443 already in use (often Apache/nginx)

`tpfwb-manager doctor` reports the port check as failed, and a production domain
does not load / has no TLS. The most common cause is an existing **Apache or
nginx** holding 80/443 — the shared TPF Workbench Traefik proxy must own them.

- Find the holder: `sudo ss -ltnp 'sport = :80'` (and `:443`).
- If it is Apache/nginx and this host is dedicated to TPF Workbench, disable it:
  `sudo systemctl disable --now apache2` (or `nginx`), then re-run `doctor`.
- If you must keep the other web server, you cannot share 80/443 — see the
  options in [reverse proxy & Apache](reverse-proxy-and-apache.md).
- After freeing the ports, start the shared proxy: `tpfwb-manager server start`
  (`1.5.3+`), then verify with
  `docker compose -f <root>/proxy/compose.yaml ps`.

## Out of disk space

Backups, images, logs, and volumes accumulate. `tpfwb-manager doctor` flags low disk.

- **See what's large:** `df -h` then `du -sh <root>/instances/*/backups` and
  `docker system df`.
- **Old backups:** copy them off-box, then prune old backup directories under
  `<root>/instances/<id>/backups/` (keep recent + off-box copies). Backups are
  plain directories; deleting an old one never touches live data.
- **Dangling images/build cache:** `docker image prune` / `docker builder prune`
  (safe — does not remove named volumes). **Do not** run `docker system prune
  --volumes`, which would target data volumes.
- Never delete `*_mysql_data`, `*_form_files`, `*_assets`,
  `*_plugin_artifacts`, or `*_plugin_artifacts_public` volumes — that is live
  instance data.

## An update is blocked or failed

- **Blocked at preflight:** re-read the dry-run reasons
  (`tpfwb-manager instance update website1 --dry-run`). Typical blocks: an
  incompatible plugin, an open security advisory, or a destructive migration.
  Resolve the named cause; destructive migrations require
  `--accept-migration-risk` *after* a verified backup.
- **Failed during apply:** it **rolls back automatically** and keeps the previous
  version running. Re-run the dry-run to see why, fix the cause, retry.
- **The manager died during an update:** see
  [the manager died during an update](#the-manager-died-during-an-update-and-the-site-is-still-closed).
- **MySQL major-version upgrade required:** approve the one-way upgrade with
  `--approve-mysql-major` only after a verified backup. Detail:
  [update](update.md).
- **Manager `self-update` says "Refusing to self-update: instance operations are
  in progress":** an instance install/update/backup/**plugin drain** is still
  running, and recreating the manager container now would interrupt it (which can
  leave a half-removed plugin). Wait for it to finish and retry. If the listed
  entries are stale (left by a crashed manager), re-run `self-update --force`.

## The site returns 503 (maintenance) and won't clear

Maintenance mode makes normal `/cms-api` traffic return a clean 503 (the manager
sets it around updates and around manual, pre-update and pre-restore backups; the
readiness probe, auth, the manager loop, and `admin.system.*` stay reachable).

- If an update or a backup is mid-flight, let it finish (an update rolls back and
  clears maintenance; a backup switches it off when it ends, also when it fails).
- If an update stopped **after** the new version was put in place, the site
  stays closed on purpose. Do not switch maintenance off by hand: restore the
  named backup (see
  [the manager died during an update](#the-manager-died-during-an-update-and-the-site-is-still-closed)).
- If it's stuck on, clear it from the CMS admin **`/admin/system`** screen, or in
  the backend container:

```bash
docker compose -f <root>/instances/website1/compose.yaml \
  exec backend php bin/console tpfwb:maintenance --disable
```

- Maintenance is the lock file `var/maintenance_mode.lock` (created at run time)
  in the backend container; there is no env switch.
  `docker compose exec backend php bin/console tpfwb:maintenance --format=json`
  shows the state; `tpfwb:maintenance --disable` ends it.

## A backup says the instance could not be fully resumed

A maintenance backup quiets the instance while it runs (maintenance mode plus a
pause of worker and scheduler; when the backend does not answer, backend, worker
and scheduler are stopped instead) and undoes that at the end, also when the
backup fails. If an undo step fails, the command fails and lists each problem
with the command that fixes it. When the message starts with `Backup <id> was
written and is complete`, the backup itself is fine and can be restored; the
instance is what needs attention. If it starts with another error (for example a
full disk), the backup was not written: fix that and run it again.

## The manager died during a backup and the site is still down

Before a maintenance backup pauses anything it writes
`<root>/instances/<id>/quiesce.json` describing what it is about to do. A clean
finish removes that file. If the manager process dies in between, the next
`tpfwb-manager instance backup <id>` (or `tpfwb-manager instance repair <id>`) reads
the journal and undoes it — but only after it holds exclusive ownership of the
instance (the same per-instance lock the web UI uses). It turns maintenance off
and starts worker/scheduler, or starts backend/worker/scheduler when the stop
path was used. The manual commands in the table below stay valid if you prefer
to fix it by hand. If backup or repair refuses because another live operation
holds the instance, wait for that operation to finish; `--force` cannot resume
writers belonging to a live owner. A leftover lock from a crashed manager whose
process is gone is stolen automatically.

| Message | What it means | Fix |
| --- | --- | --- |
| `Maintenance mode could not be switched off` | The site still shows the maintenance page. | `docker compose -f <root>/instances/<id>/compose.yaml exec backend php bin/console tpfwb:maintenance --disable`, or switch it off in the CMS at `/admin/system`. |
| `Worker & scheduler could not be started again` | Background jobs and scheduled tasks are paused. | `docker compose -f <root>/instances/<id>/compose.yaml start worker scheduler` |
| `Backend, worker & scheduler could not be started again` | The instance is down. | `docker compose -f <root>/instances/<id>/compose.yaml start backend worker scheduler`, then `tpfwb-manager instance health <id>`. |
| `The instance did not report healthy within 60 s` | The services were started but do not answer yet. | `tpfwb-manager instance health <id>`; check again in a minute. |

`Cannot take a maintenance backup … the instance is disabled` means its
containers are stopped: enable it first (`tpfwb-manager instance enable <id>`).
`… its status is unknown` means the server inventory is unreadable or does not
list the instance: run `tpfwb-manager instance repair <id>`, or take an online
backup (`tpfwb-manager instance backup <id> --online`) if you are sure it is running.

## The manager died during an update and the site is still closed

A core update writes the same `quiesce.json` while the site is closed. The file
records the phase:

- **`paused`** — nothing of the new version is in place yet. The next
  `tpfwb-manager instance backup <id>` or `tpfwb-manager instance repair <id>`
  opens the site again and prints
  `Undid an update to <version> that stopped before anything was changed.`
- **`replacing`** — the new version is in place and the database may be half
  changed. Backup, repair and a new update refuse and name the backup to
  restore. Nothing is started. Restore that backup:

```bash
tpfwb-manager instance restore <id> <backupId> --apply
```

The restore switches maintenance off after the stack is up again and removes
the journal. The web UI restore of that instance skips the usual pre-restore
backup, because the update already made the named backup and the site was
closed since.

## CMS admin shows safe mode / plugins missing

Safe mode boots the backend with core bundles only (no plugins). It's the
recovery switch for a bad plugin.

```bash
tpfwb-manager instance safe-mode disable website1   # re-enable plugins once healthy
```

Plugin safe mode is the lock file `var/plugin_safe_mode.lock` (created at run
time); there is no env switch.
`docker compose exec backend php bin/console tpfwb:safe-mode --disable` ends it.
Detail: [safe mode & recovery](safe-mode-and-recovery.md).

## "Could not check advisories" in the CMS

The advisories card degrades to *unavailable* when the official registry can't be
reached. This **does not block** the instance.

- Confirm the server has outbound internet and can reach the registry URL.
- Retry once connectivity is restored; the card refreshes on next load.

## Health reports a degraded component

`/admin/system` and `tpfwb-manager instance health` aggregate per-component status.
Components reported `not_configured` are optional and not failures.

| Component | If degraded |
| --- | --- |
| database | Check `mysql` container + healthcheck; see "won't start" above. |
| cache / redis | Check the `redis` container; confirm the instance points at it. The "Memory overcommit must be enabled" line is a host warning, not a failure — see [Redis logs "Memory overcommit must be enabled"](#redis-logs-memory-overcommit-must-be-enabled). |
| mercure | Realtime hub; `not_configured` is fine if you don't use realtime. Pages that no longer update by themselves: see [The realtime hub answers 401](#the-realtime-hub-answers-401). |
| worker (messenger) | Check the `worker` container logs; it consumes `plugin_ops`. |
| scheduler | Check the `scheduler` container logs. A current scheduler starts with `tpfwb-scheduler: due-job loop every 60s (limit=50, concurrency=4, …)`: it runs due jobs every `SCHEDULED_JOBS_TICK_SECONDS` seconds, starts a job that is due at once within about two seconds, runs up to `SCHEDULED_JOBS_CONCURRENCY` jobs together, and takes at most `SCHEDULED_JOBS_LIMIT` jobs per run (these names are in the instance environment; the limit defaults to `50` and is manager-owned). `CACHE_PREFIX_SEED` in the same file is the instance id, the Redis cache prefix. No such line means an older loop that runs jobs one after the other and ignores `SCHEDULED_JOBS_CONCURRENCY`; the manager replaces it with the next core update or change of address (saving the environment alone does not rewrite `compose.yaml`). |
| mailer | `not_configured` means no SMTP; configure it to send mail — see [Sending email / Mailpit](#sending-email--mailpit-vs-a-real-smtp-relay). |

## The realtime hub answers 401

Open pages stop updating by themselves, `/api/auth/events` answers 401, or the
backend logs `Unauthorized` when it publishes. The hub refuses the token the
backend made. It accepts a token only when all of these agree:

| Backend | Hub (`mercure` in `compose.yaml`) |
| --- | --- |
| `MERCURE_JWT_SECRET` in `secrets/secrets.env` | `MERCURE_PUBLISHER_JWT_KEY` and `MERCURE_SUBSCRIBER_JWT_KEY` in the same file |
| `MERCURE_PUBLIC_URL` in `.env` | `resource_identifier` in `MERCURE_EXTRA_DIRECTIVES` |
| fixed: `https://tpfwb.internal` | `MERCURE_TRUSTED_ISSUERS` |

The manager writes all of them. They differ after a change by hand, or while a
container still runs with old values: undo the change, then run
`docker compose up -d` in the instance directory. To change the address of the
site use **Change address…**, which writes both sides
([domains and ports](domains-and-ports.md)). A token also expires: when the
clock of the server is wrong, every token looks expired.

A **421** instead of a 401 means the hub was called under an address that is not
in its `public_urls` line (the domain of the instance, or `mercure` inside the
instance network).

## Sending email / Mailpit vs a real SMTP relay

Two different things are easy to confuse:

- **Mailpit** is a bundled **local test mailbox**. It only runs for **local-mode**
  instances, it **catches** outgoing mail so it never leaves the server, and it
  **never relays** to a real mail server. It exists so local/dev installs can see
  what *would* be sent. The default `MAILER_DSN` for a local instance is
  `smtp://mailpit:1025`.
- A **real SMTP relay** (e.g. the UniBE campus mail host) is what actually
  delivers mail to recipients. You point the instance at it with a Symfony
  Mailer **DSN**.

So "send mail through the UniBE SMTP **with Mailpit**" cannot work — Mailpit is a
sink, not a relay. Configure the relay instead.

**Send through a campus/UniBE relay without a password** (the relay accepts mail
from the server's network by IP, no credentials):

- Web console: open the instance → **Outbound email** → set the DSN to
  `smtp://smtp.unibe.ch:25` (use the "Use this example" link) → **Apply &
  restart**. Replace the host/port with your relay if it differs.
- CLI: `tpfwb-manager instance set-mailer <id> --dsn "smtp://smtp.unibe.ch:25"`.

The DSN is stored in the instance's restricted `secrets/secrets.env` (mode
`0600`), overrides the Mailpit default, and the instance restarts so every
service (backend/worker/scheduler) picks it up. With credentials, use
`smtp://user:pass@host:587`; reset to the local mailbox with **Reset to test
mailbox** (or `--clear`).

**"Could not read logs for mailpit" / `no such service: mailpit`.** The instance
has no `mailpit` service — it is local-only (and absent on production instances).
The log picker now offers Mailpit only for local-mode instances. Nothing to fix;
to send real mail, set an SMTP DSN as above.

## Redis logs "Memory overcommit must be enabled"

On startup Redis prints:

```text
WARNING Memory overcommit must be enabled! ... add 'vm.overcommit_memory = 1' to
/etc/sysctl.conf and then reboot or run 'sysctl vm.overcommit_memory=1' ...
```

This is a **host kernel** setting (`vm.overcommit_memory`), not a TPF Workbench bug,
and it is a **warning, not a failure** — the instance and its cache work without
it. It only matters if Redis ever does a background save / replication fork under
memory pressure. Neither the container nor the manager image can change a host
sysctl at runtime, so fix it **on the host** (once, for all instances):

```bash
sudo sysctl vm.overcommit_memory=1                                   # apply now
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/99-tpfwb-redis.conf   # persist across reboots
```

`tpfwb-manager doctor` reports this as a warning (`resources.overcommit`) with the
same fix when it detects `vm.overcommit_memory=0`. No restart of the instances is
required; the warning stops the next time Redis starts.

## Admin/plugin action fails with "CSRF validation failed" only on the live domain

Symptom: an admin or plugin action that **works on a local Docker instance**
fails on the **deployed production domain** with `CSRF validation failed` — e.g.
the SurveyJS plugin's **New survey → Create** dialog.

Cause: the backend validates the browser **Origin** of state-changing requests.
The frontend BFF forwards the real browser Origin to the backend, so locally that
is `http://localhost:<port>` (allowed) but in production it is
`https://<your-domain>`. Managers **before `1.5.6`** generated a
`CORS_ALLOW_ORIGIN` that allowed **only localhost**, so the backend rejected
every admin/plugin POST from the real domain as a failed origin/CSRF check.

Fix:

1. Update the manager to **`1.5.6+`** (the generated `CORS_ALLOW_ORIGIN` now
   includes the instance's own `https://<domain>` for production instances).
2. Regenerate the instance `.env` so it picks up the corrected value, then it
   restarts automatically. The simplest no-op repair is to re-apply the current
   address:

   ```bash
   tpfwb-manager instance set-address <id> --domain <your-domain>   # same domain is a valid repair
   ```

   (An `instance update`, an env change, or `set-address` all regenerate `.env`.)
3. Verify in the manager web console → instance → **Environment**: the
   `CORS_ALLOW_ORIGIN` value now contains your domain. As a manual override you
   can also set `CORS_ALLOW_ORIGIN` there to a regex covering your origin(s).

If `CORS_ALLOW_ORIGIN` already includes your domain and CSRF still fails, the
cause is no longer manager-side — check that the frontend forwards the session /
CSRF cookie and the `Origin` header to the backend (a frontend/backend concern).

## Frontend logs `getaddrinfo ENOTFOUND backend` / `fetch failed`

The frontend (Next.js) reaches the backend over the private instance network at
`http://backend:8080`. `getaddrinfo ENOTFOUND backend` means Docker's DNS has **no
running `backend` container** to resolve at that moment; `failed to pipe response`
/ `UND_ERR_SOCKET other side closed` mean a connection dropped mid-request. Both
point at the **backend container being down or restarting**, not at the frontend.

- A short burst right after installing/updating a plugin or running an update is
  expected — the backend is recreated and the frontend retries. It clears on its
  own once the backend is healthy again.
- A continuous flood means the backend is **crash-looping**. Check it:

  ```bash
  tpfwb-manager instance health <id>
  docker compose -f <root>/instances/<id>/compose.yaml ps
  docker compose -f <root>/instances/<id>/compose.yaml logs --tail=200 backend
  ```

  Read the backend log for the real error (a bad plugin, a failed migration, or
  an out-of-memory kill if a tight `memory` limit was set). If a plugin broke it,
  use [safe mode](safe-mode-and-recovery.md); if an update broke it, it should
  have rolled back — see [an update is blocked or failed](#an-update-is-blocked-or-failed).

## Backend crash-loops: `Class "...Bundle" not found` (half-removed plugin)

Symptom: the backend logs, on a loop, e.g.:

```text
[critical] Uncaught Error: Class "Humdek\SurveyJsBundle\HumdekSurveyJsBundle" not found
```

Cause: a plugin uninstall was **interrupted** — most often a `self-update` ran at
the same time and recreated containers mid-drain. The plugin package was removed
but the generated bundle registration still names it, so the Symfony kernel
cannot boot at all (even `bin/console` fatals). The instance 500s every request.

Fix (manager `1.5.8+`):

```bash
tpfwb-manager instance plugin-recover <id>
```

It boots the backend in safe mode (creating the safe-mode marker directly, since
the kernel is dead), finalizes the pending uninstall, repairs the bundle
registration from the database, then verifies a clean boot. If it cannot fully
clear it, it keeps the instance UP in safe mode and tells you to re-trigger the
uninstall from the CMS admin or restore a backup. Details:
[safe mode & recovery](safe-mode-and-recovery.md#recover-a-backend-that-crash-loops-after-a-half-removed-plugin).

Prevention: since `1.5.8`, `self-update` refuses to run while an instance
operation (install/update/backup/**plugin drain**) is in progress — see below.

## Can't reach the web UI / BFF

- The BFF binds to **`127.0.0.1:8765`** by default and refuses a non-loopback
  bind without `--allow-non-local`. Reach a remote server over an SSH tunnel:
  `ssh -L 8765:127.0.0.1:8765 you@your-server`.
- Sign-in fails / no account yet? The **first** operator is created on the
  console's one-time setup screen (only while zero operators exist) or with
  `tpfwb-manager admin create` (see
  [security hardening](security-hardening.md)).
- A blocked request may be the Host-header (DNS-rebinding) guard — use the tunnel
  and `http://127.0.0.1:8765`, not a public hostname.
- **Updated the manager but still see the old GUI?** The GUI is a single-page
  app already loaded in your browser, so it does not change until you reload.
  After a `self-update`:
  - **Reload the page** — hard refresh (`Ctrl`/`Cmd`+`Shift`+`R`). Manager
    `1.5.2+` serves the app shell `no-cache`, so the reload picks up the new
    build; coming from an older manager, the hard refresh drops the stale shell.
  - **You do NOT need to stop your SSH tunnel.** The tunnel forwards to the host
    port the recreated container re-publishes (`127.0.0.1:8765`); a `self-update`
    just drops in-flight connections briefly, so reconnect/reload — do not tear
    the tunnel down.
  - **The GUI container must actually be recreated.** Run the update from a
    *separate* shell with the wrapper (`./tpfwb.sh update` / `.\tpfwb.ps1 update`) or
    `tpfwb-manager self-update`; this recreates `tpfwb-manager-web` on the new image. A
    `self-update` run *inside* the `tpfwb-manager-web` container cannot restart
    itself — it prints a note telling you to restart it (`./tpfwb.sh up`).
  - **Still old after a reload?** Then the running container is on an **old
    image**, and no browser cache-clearing can fix it. Force a clean recreate:
    `./tpfwb.sh reinstall` (`.\tpfwb.ps1 reinstall`) — it stops the GUI, `docker pull`s
    the image fresh, and starts it again. Confirm the version on the dashboard's
    **Manager** card matches what you expect (it reads the *running* build, so a
    wrong number here means the container, not the browser, is stale).
  - **Expecting changes that are not released yet?** The dashboard version is the
    source of truth: features land in the image only once that version is built
    and published (or, in a source checkout, after `npm run build`). A version
    bump in the changelog alone does not change a running image.
  - Make sure only **one** `tpfwb-manager web` process is running (a leftover
    container still bound to `127.0.0.1:8765` keeps serving the old version).
  - See [reverse proxy & Apache](reverse-proxy-and-apache.md#i-updated-the-manager-but-still-see-the-old-gui).

## "DENIED (cross-instance)" from the manager

The backend never trusts a browser-provided `instanceId`; cross-instance update
attempts are denied and logged. Run `process-operations` against the **matching**
instance (the default exec transport always targets the right backend; with
`--backend-url`, use that instance's own URL and per-instance `--token`).
Detail: [update](update.md).

## CMS update request stuck on "requested"

Nothing is draining the operations queue. The CMS System page shows the
**manager loop** component ("last seen") — `down` or stale means no drain loop
has contacted this instance recently. Start one:

- the web console (`tpfwb-manager web`, wrapper: `./tpfwb.sh up`) drains all
  instances automatically — see
  [GUI instance management](gui-instance-management.md);
- or run `tpfwb-manager instance process-operations <id>` once / wire the
  systemd-or-cron trigger from [`deploy/`](../../deploy/README.md);
- `not_configured` means the instance has no manager token (installed by a
  manager `< 0.1.6`): run `tpfwb-manager instance update <id>` or
  `tpfwb-manager instance repair <id>` to backfill it, which recreates the
  backend with the token injected.

## Instance shows `broken` / "Instance not found in this state root"

A `broken` badge in `instance list` (or an error naming the state root and the
known instances) means the instance's manifest is missing or unreadable while
other state (lock file, compose file, backups) still exists.
`tpfwb-manager instance repair <id>` reconstructs the manifest from the newest
backup snapshot, or from the inventory + lock + compose files when no backup
exists, and re-registers the instance in the inventory if needed.

## Still stuck

Collect a redacted [support bundle](support-bundle.md) and include what you were
doing, the exact command, and the output of `tpfwb-manager instance health <id>` and
`tpfwb-manager doctor`.
