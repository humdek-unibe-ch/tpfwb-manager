# Back up and restore an instance

Audience: Server operators
Status: Active
Applies to: `tpfwb-manager` (manager tool `0.1.0+`)
Last verified: 2026-12-24
Source of truth: `apps/cli/src/commands/instance.ts`, `packages/app-actions/src/actions/backup.ts`, `packages/backup/src`

Backups are **checksummed** and cover every required area. Restores are
**validated** against the backup's integrity manifest before anything is written,
and the **secret policy** is explicit (same-instance restores keep secrets;
clone-style restores get fresh secrets).

Both actions are also available in the persistent web UI. A restore from the
web UI takes an automatic pre-restore backup first, except when the site is
still closed after an update that stopped in the middle of replacing the
version: that update already made the backup, and a new backup would refuse.
See [GUI instance management](gui-instance-management.md). For **automatic
nightly backups with GFS retention**, see
[Scheduled backups and retention](scheduled-backups.md).

## Create a backup

```bash
tpfwb-manager instance backup website1
# Backup backup-20260608-website1-001 -> /opt/tpfwb/instances/website1/backups/backup-20260608-website1-001
# Mode: maintenance  Areas: database, uploads, plugin_artifacts, manifest, lock  Files: N

tpfwb-manager instance backup website1 --online      # no downtime, see below
```

Several backups on the same day get distinct sequence numbers automatically
(`…-001`, `…-002`, …); pass `--seq <n>` only to force a specific one.

The command refuses while an operation (update, restore, plugin job) is running
on the **same** instance, because the backup would overlap with it. Wait for the
operation to finish. If the listed entry is stale (a crashed manager left it
behind), run the backup again with `--force`. `--force` never overrides a live
instance lock.

Each backup writes a manifest with per-file SHA-256 checksums, the list of
included areas, and its required **origin** — `manual` (CLI/GUI), `scheduled`
(nightly run), `pre_update`, or `pre_restore` (automatic safety backups). A
manifest without `origin` is refused (listing skips it; restore fails
validation). The origin is shown as a badge in the web console and controls
automatic retention: **manual backups are never pruned automatically**
(see [scheduled-backups.md](scheduled-backups.md)).

Take a backup before every risky operation. Updates already take one
automatically (see [update](update.md)).

### What is in a backup, and downtime

The **uploads** area is the instance's private files: form uploads
(`<project>_form_files` volume, `/app/var/form-files` in the containers) and
admin assets (`<project>_assets`, `/app/var/assets`). Plugin artifacts and the
database dump are archived next to them.

A backup is written in one of two **modes**; the manifest records which one.

| Mode | When | What happens | Consistent? |
| --- | --- | --- | --- |
| `maintenance` | Default for manual, pre-update and pre-restore backups | The site is put in maintenance mode (visitors get the maintenance page, normal API requests get a 503; health, login and system management stay reachable) and `worker` and `scheduler` pause while the database is dumped and the volumes are archived. Everything is undone afterwards, also when the backup fails. The backend and frontend keep running. | Yes: no database row without its file |
| `online` | Scheduled nightly backups, and `--online` (CLI) or **Online (no downtime)** (web console) | Nothing is paused. | No: an upload or delete during the backup can leave the dump and the archives slightly apart |

Before a `maintenance` backup copies anything, it waits until `worker` and
`scheduler` have finished what they are running: a plugin install or a scheduled
job is no longer cut off. When nothing runs, this takes a moment; otherwise it
can take up to 16 minutes, and the site stays closed during that time. An
instance gets this waiting time when its `compose.yaml` is written again, for
example by the next core update. An `online` backup pauses nothing and does not
wait.

A backup that fails leaves no folder behind: the database dump it had already
written is deleted again.

If the backend does not answer (a broken instance still has to be backed up
before a repair or restore), the manager stops `backend`, `worker` and
`scheduler` for the backup instead, starts them again, and waits up to 60 s
until the instance is healthy. If maintenance mode was already on, it stays on.

A `maintenance` backup is refused, and nothing is created, when the instance is
**disabled**, removed, or its status cannot be read: nothing is known to be
running that could be quieted. Enable the instance first; if only the status
cannot be read and you are sure it is running, use `--online`. A backup is also
refused on a host that cannot archive Docker volumes, because it would silently
miss the uploads.

If the instance cannot be resumed after the backup, the command fails with the
reason and the command that fixes it, and says whether the backup itself was
written. See
[Troubleshooting](troubleshooting.md#a-backup-says-the-instance-could-not-be-fully-resumed).

A core update keeps the writers paused from its backup until the update ends;
see [update](update.md).

## Inspect / validate a restore (no changes)

Restore is a two-phase command: by default it **validates** the backup and prints
the **plan**; nothing is materialised until you pass `--apply`.

```bash
tpfwb-manager instance restore website1 backup-20260608-website1-001
```

If validation fails (checksum mismatch, missing area, a file missing from an
area, unknown backup id) the command prints the errors and exits non-zero — no
changes are made. Every area has a fixed list of files (`uploads` is
`form_files.tgz` and `assets.tgz`; `plugin_artifacts` is `plugin_artifacts.tgz`
and `plugin_artifacts_public.tgz`), and a backup that does not list all of them
is refused before the stack is stopped.

## Apply a restore

### Same instance (default)

Restores in place. Existing secrets are **preserved**. The database is emptied
before the backup is imported, so it is exactly as it was: tables made after the
backup, for example by a plugin installed later, are **removed**. If an update stopped
after the new version was put in place, this restore opens the site again and
removes the leftover journal (see [update](update.md)):

```bash
tpfwb-manager instance restore website1 backup-20260608-website1-001 --apply
# "Same-instance restore: existing secrets preserved in place."
```

The restore also mounts the instance's plugins again. If that fails, the restore
itself still counts, and you see
`Warning: the plugins could not be mounted: <reason>`. Disable the instance and
enable it again to retry (see
[Clone and remove](clone-remove.md#enable-bring-a-stopped-instance-back)).

### Restore as a clone

Restore a backup into a **different** instance identity, with **fresh** secrets
that share nothing with the source:

```bash
tpfwb-manager instance restore website1 backup-20260608-website1-001 \
  --mode restore_as_clone --new-domain website1-copy.example.ch --apply
# "Fresh secrets written: N files (source secrets never reused)."
```

### Disaster recovery (importing another instance's backup)

Importing a backup that came from a **different** instance is blocked unless you
explicitly acknowledge it:

```bash
tpfwb-manager instance restore website1 <backupId> --disaster-recovery-import --apply
```

## When the server is lost

A backup holds **no secrets**, on purpose: whoever gets a copy of a backup does
not get the passwords and keys of the instance. It does hold all content and
personal data, so keep the copies in a safe place.

Before it happens: copy the backup folders,
`<root>/instances/<id>/backups/<backupId>/`, to another machine regularly. A
backup that is only on the lost server is lost too.

On the new server:

1. Install the manager and prepare the server (see
   [Install](install.md)).
2. Install an instance with the **same id** and the **same version** as the lost
   one. Both are in `tpfwb.instance.json` in the backup folder.
3. Copy the backup folder into `<root>/instances/<id>/backups/`.
4. Look at the plan, then apply it:

   ```bash
   tpfwb-manager instance restore website1 <backupId>
   tpfwb-manager instance restore website1 <backupId> --apply
   ```

5. Check the result with `tpfwb-manager instance health website1`.

Afterwards:

- All content, accounts, answers and uploaded files are back.
- Everyone signs in again, with the same password as before.
- Enter the **secret plugin settings** (for example a licence key) and the
  **Firebase keys** on the Push apps screen again. The key that encrypts them
  belonged to the lost server.

## Restore modes at a glance

| Mode | Identity | Secrets |
| --- | --- | --- |
| `same_instance` (default) | Same instance | Preserved in place |
| `restore_as_clone` | New identity (`--new-domain`) | Regenerated (fresh) |

## Verify

```bash
tpfwb-manager instance health website1
```

## Related

- [Scheduled backups](scheduled-backups.md) — automatic nightly backups + GFS retention.
- [Clone & remove](clone-remove.md) — copy a live instance (not from a backup).
- [Update](update.md) — updates back up automatically and roll back on failure.
