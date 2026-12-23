# Local Windows walkthrough: install, GUI, publish a small update, update

Audience: Server operators and developers new to the TPF Workbench Manager
Status: Active
Applies to: `tpfwb-manager` (manager tool `0.1.0`, TPF Workbench 0.x pre-release line) on Windows 10/11
Last verified: 2026-06-10
Source of truth: `apps/cli/src/bin.ts`, `apps/web/src/bin.ts`, `e2e/build-images.mjs`, `e2e/build-test-registry.mjs`, `e2e/serve-registry.mjs`, [rehearsal-publish-install-update.md](rehearsal-publish-install-update.md)

This is the **beginner-friendly, copy-paste guide** for trying the whole
TPF Workbench distribution story on a Windows machine, end to end, without touching
anything public:

1. install the manager from source,
2. install a TPF Workbench instance with the **GUI wizard** (and the CLI),
3. "publish" a small update to a **local test registry**,
4. update the instance **via the manager** and **via the CMS admin UI**.

Everything runs against a disposable directory, a localhost-only registry, and
dev-signed `test`-channel releases. Nothing here can reach the public registry
or production keys. It is the Windows-flavoured companion of
[rehearsal-publish-install-update.md](rehearsal-publish-install-update.md);
read that page for the "why" behind each step.

> Just want to **test TPF Workbench on Windows** with the published manager image —
> no Node, no source checkout? Use the
> [Windows quickstart](windows-quickstart.md) instead. This page is for
> developing the manager/CMS from source.

## 0. What you need (once)

| Tool | Why | Check |
|------|-----|-------|
| **Docker Desktop** (WSL2 backend) | All TPF Workbench services are containers | `docker compose version` |
| **Node.js 22+** | The manager is a Node/TypeScript monorepo | `node --version` |
| **Git** + **Git Bash** | All commands below are written for Git Bash | `git --version` |

> Use **Git Bash** (ships with Git for Windows) for every command in this
> guide. PowerShell works too, but `export VAR=...` becomes
> `$env:VAR = "..."` and paths differ — Git Bash keeps the commands identical
> to the Linux docs.

Check out the three repos **as siblings** (the image builds expect this):

```text
D:/TPF/TPF Workbench/tpfwb-manager
D:/TPF/TPF Workbench/tpfwb-backend
D:/TPF/TPF Workbench/tpfwb-frontend
```

Then install dependencies once:

```bash
cd /d/TPF/TPF Workbench/tpfwb-manager
npm ci
```

## 1. Build the TPF Workbench images locally

```bash
node e2e/build-images.mjs
```

This builds the four images (`backend`, `worker`, `scheduler` from
`tpfwb-backend/docker/Dockerfile`; `frontend` from
`tpfwb-frontend/Dockerfile`), each tagged `:e2e`. The first run takes a
few minutes; afterwards it is mostly Docker cache hits. Expected output ends
with the four image names.

> Docker Desktop must be running. If the build fails immediately, open Docker
> Desktop and wait until the whale icon stops animating, then retry.

## 2. "Publish" a release: build and serve a local test registry

```bash
node e2e/build-test-registry.mjs --out "$HOME/tpfwb-test-registry"
```

This reads your local image digests and writes a complete dev-signed registry
with **two versions: `0.1.0` (base) and `0.1.1` (the update you will install
later)** — the same `registry.json` + signed release documents the public
registry serves, but on the `test` channel with the dev key.

Serve it in **its own Git Bash window** and leave it running:

```bash
cd /d/TPF/TPF Workbench/tpfwb-manager
node e2e/serve-registry.mjs "$HOME/tpfwb-test-registry" 8787
# serving ... at http://127.0.0.1:8787/  — press Ctrl+C to stop
```

Sanity check: open <http://127.0.0.1:8787/registry.json> in a browser. You
should see `core`, `frontend`, `scheduler`, `worker`, and `plugins` arrays.

## 3. Point the manager at the test registry and a throwaway root

In the Git Bash window you will run manager commands from:

```bash
cd /d/TPF/TPF Workbench/tpfwb-manager
export TPFWB_TRUSTED_KEYS="$HOME/tpfwb-test-registry/keys/trusted-keys.json"
export TPFWB_ROOT="$HOME/tpfwb-root"
```

- `TPFWB_TRUSTED_KEYS` — signature verification runs for real, against the
  dev key the test registry was signed with.
- `TPFWB_ROOT` — every file the manager writes (instances, backups,
  manifests) lands under this throwaway directory. Delete it afterwards and
  your machine is clean.

> These variables only exist in the current Git Bash window. If you open a new
> window, export them again.

## 4. Install an instance — Option A: the GUI wizard

Build the SPA once, then start the localhost-only web console:

```bash
npm run build
npm -w @tpfwb/manager-web exec tpfwb-manager-web -- --root "$HOME/tpfwb-root"
# TPF Workbench Manager console (vX.Y.Z): http://127.0.0.1:8765
```

Open <http://127.0.0.1:8765>. On the fresh root the console first asks you to
**create the operator account** (any e-mail + password — this is the manager
sign-in, not the CMS admin), then opens the **create-instance wizard**
automatically:

1. **Welcome → Preflight** — Docker, outbound HTTPS, registry, host
   resources run automatically. All should be green (the internet check needs
   any outbound HTTPS, not the registry).
2. **Basics** — display name, id `demo1`, an admin e-mail (leave the mailer
   DSN empty to use the bundled Mailpit).
3. **Address** — mode **Local Docker test**, port `8080`.
4. **Release** — registry `http://127.0.0.1:8787/`, channel `test`, version
   `0.1.0`. The wizard fetches the index and verifies the release signature
   against your dev trusted-keys file.
5. **Review → Install** — the wizard initializes the server, pulls the
   images, brings the stack up, provisions (DB → migrations → admin user →
   plugins → caches → health), and streams the journaled log live. The
   generated CMS admin password is saved in the owner-only file
   `<instance>/secrets/admin_password` — read it there and delete the file
   after the first sign-in.

## 4b. Install an instance — Option B: the CLI

The same install from the command line (skip if you used the wizard; or use a
different id/port to have two instances side by side):

```bash
npm run cli -- server init --server-id demo --mode local

npm run cli -- instance install --id demo1 --mode local --port 8080 \
  --registry http://127.0.0.1:8787/ --channel test --version 0.1.0 \
  --provision --admin-email admin@example.test
```

Verify it is alive:

```bash
curl -fsS http://127.0.0.1:8080/cms-api/v1/health
npm run cli -- instance health demo1
```

Log in at <http://127.0.0.1:8080> with the admin email + printed password, and
open **Admin → System** — the page shows TPF Workbench `0.1.0`, the deployment kind
**Docker image**, and the frontend version injected by the manager.

## 5. Make a small change and "push" the update

The test registry already contains `0.1.1` built from the same images, so you
can update right away. To rehearse a **real code change**:

1. Edit something visible in `tpfwb-backend` or `tpfwb-frontend`.
2. Rebuild the images and the registry — the new digests flow into `0.1.1`:

   ```bash
   node e2e/build-images.mjs
   node e2e/build-test-registry.mjs --out "$HOME/tpfwb-test-registry"
   ```

   (The registry server picks up the new files automatically; no restart needed.)

This mirrors the real pipeline: tag → CI builds images → digests are written
into a signed core release in the registry. The real flow is documented in the
registry repo's `docs/operations/release-runbook.md`.

## 6. Update the instance — path A: via the manager

Always dry-run first:

```bash
npm run cli -- instance update demo1 --channel test --version 0.1.1 --dry-run
npm run cli -- instance update demo1 --channel test --version 0.1.1
npm run cli -- instance health demo1
```

The manager puts the site in maintenance, takes a backup while nothing can
write, re-pins the `0.1.1` digests, runs migrations, health-checks, and opens
the site again; on failure it rolls back automatically. Reload
**Admin → System** in the CMS — the version now reads `0.1.1`.

## 7. Update the instance — path B: requested from the CMS

The CMS never controls Docker. An admin **requests** an update; the manager
claims and executes it:

1. In the instance's admin UI open **Admin → System** (Maintenance & updates).
2. Pick the target version — the dropdown is fed by the registry — and click
   **Check compatibility**, then **Request update** to `0.1.1` (if you are
   already on `0.1.1`, rebuild the registry with a newer version first).
3. Let the manager process the queued request. The per-instance
   `TPFWB_MANAGER_TOKEN` was generated at install and injected into the
   backend, and the default transport execs into the backend container, so no
   URL or token is needed:

   ```bash
   npm run cli -- instance process-operations demo1
   ```

   (An instance installed by an older manager gets the token backfilled by its
   next `instance update` or `instance repair`. The explicit HTTP transport —
   `--backend-url http://127.0.0.1:8080 --token "$TPFWB_MANAGER_TOKEN"` —
   remains available for remote setups.)
4. Watch the status on the same admin page until it reads **succeeded**.

## 8. Clean up

```bash
npm run cli -- instance remove demo1 --mode full_delete --delete-volumes \
  --confirm "delete demo1"
rm -rf "$HOME/tpfwb-root" "$HOME/tpfwb-test-registry"
```

Stop the registry server window with `Ctrl+C`. Docker images tagged `:e2e` can
stay (they are reused on the next rehearsal) or be removed with
`docker image prune`.

## Troubleshooting (Windows specifics)

| Symptom | Cause / fix |
|---------|-------------|
| `docker: command not found` in Git Bash | Docker Desktop not running, or Git Bash opened before Docker was installed — restart the terminal. |
| Image build extremely slow | Ensure the repos live on a local NTFS drive (not a network share) and WSL2 backend is enabled in Docker Desktop settings. |
| Port `8080`/`8787`/`8765` already in use | Pick other ports (`--port`, the serve-registry port argument, `--port` on `tpfwb-manager-web`). |
| `export` not recognised | You are in PowerShell/cmd — use Git Bash, or translate to `$env:NAME = "value"`. |
| Health check fails right after install | First boot can take a minute on Windows filesystems; re-run `npm run cli -- instance health demo1`. |
| Wizard says registry unreachable | The serve-registry window was closed, or you typed `https` instead of `http` for the local URL. |

## Where to go next

- The full pipeline rehearsal (backup, restore, clone, rollback, two-instance
  isolation): [rehearsal-publish-install-update.md](rehearsal-publish-install-update.md)
- Real production install on a server: [install.md](install.md)
- How real releases are published (tags → images → signed registry entries):
  `tpfwb-registry` repo, `docs/operations/release-runbook.md`
