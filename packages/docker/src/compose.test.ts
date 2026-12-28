// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest';
import { DATA_VOLUMES, type InstanceImages } from '@tpfwb/manager-schemas';
import {
  buildInstanceCompose,
  composeProjectName,
  generateInstanceComposeYaml,
  type InstanceComposeSpec,
} from './compose.js';
import { assertComposeSafe, findDockerSocketMounts, findProxyNetworkViolations } from './guards.js';

const images: InstanceImages = {
  backend: 'ghcr.io/x/backend:1.5.0@sha256:b',
  frontend: 'ghcr.io/x/frontend:1.5.0@sha256:f',
  scheduler: 'ghcr.io/x/scheduler:1.5.0@sha256:s',
  worker: 'ghcr.io/x/worker:1.5.0@sha256:w',
  mysql: 'mysql:8.4',
  redis: 'redis:8.8',
  mercure: 'dunglas/mercure:v1.1.9',
};

const prodSpec: InstanceComposeSpec = {
  instanceId: 'website1',
  mode: 'production',
  domain: 'website1.example.ch',
  images,
};

function svc(doc: ReturnType<typeof buildInstanceCompose>, name: string): Record<string, unknown> {
  return (doc.services as Record<string, Record<string, unknown>>)[name]!;
}

describe('buildInstanceCompose (production)', () => {
  const doc = buildInstanceCompose(prodSpec);

  it('uses a unique compose project name', () => {
    expect(doc.name).toBe('tpfwb_website1');
    expect(composeProjectName('website1')).toBe('tpfwb_website1');
  });

  it('includes every required per-instance service incl. a scheduler', () => {
    const services = Object.keys(doc.services as object);
    for (const required of ['frontend', 'backend', 'worker', 'scheduler', 'mysql', 'redis', 'mercure']) {
      expect(services).toContain(required);
    }
  });

  it('attaches only edge-routed services (frontend, mercure) to the shared proxy network', () => {
    expect(svc(doc, 'frontend').networks).toContain('tpfwb_proxy');
    expect(svc(doc, 'mercure').networks).toContain('tpfwb_proxy');
    for (const name of ['backend', 'worker', 'scheduler', 'mysql', 'redis']) {
      expect(svc(doc, name).networks).toEqual(['instance']);
    }
    expect(findProxyNetworkViolations(doc)).toHaveLength(0);
  });

  it('routes the Mercure hub at the edge under /.well-known/mercure', () => {
    // Regression: without this router the path fell through to the frontend's
    // bare Host() rule and 404'd, so every subscriber (frontend BFF
    // /api/auth/events, mobile) failed with 503. The longer Host+PathPrefix
    // rule outranks the frontend router by Traefik's default priority.
    const labels = (svc(doc, 'mercure').labels as string[]).join(' ');
    expect(labels).toContain('Host(`website1.example.ch`) && PathPrefix(`/.well-known/mercure`)');
    expect(labels).toContain('traefik.http.services.website1-mercure.loadbalancer.server.port=80');
    expect(labels).toContain('traefik.http.routers.website1-mercure.tls.certresolver=letsencrypt');
  });

  it('keeps MySQL data in a per-instance persistent volume', () => {
    expect(svc(doc, 'mysql').volumes).toContain('mysql_data:/var/lib/mysql');
    const volumes = doc.volumes as Record<string, { name: string }>;
    expect(volumes.mysql_data!.name).toBe('tpfwb_website1_mysql_data');
  });

  it('starts MySQL without extra options: no migration creates a stored routine (F771)', () => {
    expect(svc(doc, 'mysql').command).toBeUndefined();
  });

  it('configures log rotation for every long-running service', () => {
    for (const name of ['frontend', 'backend', 'worker', 'scheduler', 'mysql', 'redis', 'mercure']) {
      const logging = svc(doc, name).logging as { driver: string; options: Record<string, string> };
      expect(logging.driver).toBe('json-file');
      expect(logging.options['max-size']).toBe('10m');
      expect(logging.options['max-file']).toBe('5');
    }
  });

  it('never mounts the Docker socket', () => {
    expect(findDockerSocketMounts(doc)).toHaveLength(0);
  });

  it('loads secrets from a 0600 env file for every secret-aware service, but not the frontend', () => {
    for (const name of ['backend', 'worker', 'scheduler', 'mysql', 'redis', 'mercure']) {
      expect(svc(doc, name).env_file).toEqual(['.env', 'secrets/secrets.env']);
    }
    expect(svc(doc, 'frontend').env_file).toEqual(['.env']);
  });

  it('mounts the per-instance JWT keypair read-only into the Symfony services', () => {
    for (const name of ['backend', 'worker', 'scheduler']) {
      expect(svc(doc, name).volumes).toContain('./secrets/jwt:/app/config/jwt:ro');
    }
  });

  it('bind-mounts the instance .env at /app/.env so the Symfony dotenv boot never fatals', () => {
    // Regression: published core images <= 0.1.2 bake no /app/.env, so every
    // `php bin/console …` (and FrankenPHP request boot) died with "Unable to
    // read the /app/.env environment file" — install provisioning failed at
    // `wait_db`. env_file only injects process env; it never creates the file.
    for (const name of ['backend', 'worker', 'scheduler']) {
      expect(svc(doc, name).volumes).toContain('./.env:/app/.env:ro');
    }
    // Non-Symfony services do not need (and must not get) the dotenv mount.
    for (const name of ['frontend', 'mysql', 'redis', 'mercure']) {
      expect(svc(doc, name).volumes ?? []).not.toContain('./.env:/app/.env:ro');
    }
  });

  it('disables the inherited FrankenPHP healthcheck on worker/scheduler (console loops, not web servers)', () => {
    // Regression: worker/scheduler images are built FROM the backend image and
    // inherit its HEALTHCHECK (curl to Caddy admin :2019). Those services run
    // console loops — the check can never pass, so `docker ps` branded healthy
    // containers "(unhealthy)" forever.
    expect(svc(doc, 'worker').healthcheck).toEqual({ disable: true });
    expect(svc(doc, 'scheduler').healthcheck).toEqual({ disable: true });
    // The backend DOES run FrankenPHP: keep the image's own healthcheck.
    expect(svc(doc, 'backend').healthcheck).toBeUndefined();
  });

  it('gives worker and scheduler time to finish', () => {
    // Regression (F95): Docker killed a running plugin install or job after 10 seconds.
    expect(svc(doc, 'worker').stop_grace_period).toBe('16m');
    expect(svc(doc, 'scheduler').stop_grace_period).toBe('16m');
    expect(svc(doc, 'backend').stop_grace_period).toBeUndefined();
  });

  it("runs the scheduler image's own loop: no command or entrypoint override (F309)", () => {
    // Regression: the compose replaced the image's CMD with its own
    // `execute-due; sleep` loop, so a manager-installed instance never got the
    // wake signal (a job due at once waited for the next tick), the parallel
    // runner (`--concurrency`) or the per-type time limits that the image's
    // `docker/scheduler/prod-entrypoint.sh` provides.
    const scheduler = svc(doc, 'scheduler');
    expect(scheduler.command).toBeUndefined();
    expect(scheduler.entrypoint).toBeUndefined();
    expect(generateInstanceComposeYaml(prodSpec)).not.toContain('execute-due');
    // The loop's settings (SCHEDULED_JOBS_TICK_SECONDS / _CONCURRENCY) reach the
    // container through the instance .env that it loads. An `environment:` entry
    // would outrank that file and ignore the operator's edits in the editor.
    expect(scheduler.env_file).toEqual(['.env', 'secrets/secrets.env']);
    expect(scheduler.environment).toBeUndefined();
  });

  it('mounts persistent uploads + plugin-artifact volumes on every Symfony service', () => {
    for (const name of ['backend', 'worker', 'scheduler']) {
      const volumes = svc(doc, name).volumes as string[];
      // Nothing is written under public/uploads any more.
      expect(volumes.some((v) => v.endsWith(':/app/public/uploads'))).toBe(false);
      expect(volumes).toContain('plugin_artifacts:/app/var/plugins');
      expect(volumes).toContain('plugin_artifacts_public:/app/public/plugin-artifacts');
      // Uploads live outside public/: form files and admin assets.
      expect(volumes).toContain('form_files:/app/var/form-files');
      expect(volumes).toContain('assets:/app/var/assets');
    }
  });

  it('declares per-instance named volumes for uploads + both plugin-artifact paths', () => {
    const volumes = doc.volumes as Record<string, { name: string }>;
    expect(volumes.uploads).toBeUndefined();
    expect(volumes.plugin_artifacts!.name).toBe('tpfwb_website1_plugin_artifacts');
    expect(volumes.plugin_artifacts_public!.name).toBe('tpfwb_website1_plugin_artifacts_public');
    expect(volumes.form_files!.name).toBe('tpfwb_website1_form_files');
    expect(volumes.assets!.name).toBe('tpfwb_website1_assets');
  });

  it('declares exactly the volumes backup, restore, clone and remove know about (DATA_VOLUMES)', () => {
    // Those four actions loop over DATA_VOLUMES. A volume declared here but missing
    // from that list would be left out of every backup and every removal — silent
    // data loss — and the other way round they would act on a volume that is not there.
    expect(Object.keys(doc.volumes as object).sort()).toEqual([...DATA_VOLUMES].sort());
  });

  it('hands the data volumes to www-data before any Symfony service starts', () => {
    // Regression: the engine creates named volumes root-owned, but PHP runs as
    // www-data (uid 33) — the first in-CMS plugin install died with
    // `mkdir(): Permission denied` on /app/var/plugins. A one-shot root init
    // container chowns the mount points; app services gate on its completion.
    const init = svc(doc, 'volume-init');
    expect(init.image).toBe(images.backend);
    expect(init.user).toBe('0');
    expect(init.entrypoint).toEqual(['sh', '-c']);
    const script = (init.command as string[]).join(' ');
    expect(script).toContain('chown 33:33');
    for (const dir of ['/app/var/plugins', '/app/public/plugin-artifacts', '/app/var/form-files', '/app/var/assets']) {
      expect(script).toContain(dir);
    }
    expect(init.volumes).toEqual([
      'plugin_artifacts:/app/var/plugins',
      'plugin_artifacts_public:/app/public/plugin-artifacts',
      'form_files:/app/var/form-files',
      'assets:/app/var/assets',
    ]);
    // One-shot: no restart policy (compose default "no"), private network only.
    expect(init.restart).toBeUndefined();
    expect(init.networks).toEqual(['instance']);
    for (const name of ['backend', 'worker', 'scheduler']) {
      const deps = svc(doc, name).depends_on as Record<string, { condition: string }>;
      expect(deps['volume-init']).toEqual({ condition: 'service_completed_successfully' });
    }
  });

  it('enforces a Redis password without inlining it', () => {
    const redis = svc(doc, 'redis');
    expect((redis.command as string[]).join(' ')).toContain('requirepass');
    expect((redis.healthcheck as { test: string[] }).test.join(' ')).toContain('REDIS_PASSWORD');
  });

  it('defers secret env expansion to the container shell, never compose parse time', () => {
    // Regression: a single `$REDIS_PASSWORD` is interpolated by `docker
    // compose` when it PARSES the file — from the host env / project `.env`,
    // where the secret intentionally does not exist. Redis then silently
    // started with an empty --requirepass (auth disabled) and every compose
    // call warned "REDIS_PASSWORD variable is not set". `$$` keeps the
    // literal `$VAR` for the container shell, which has the secret env_file.
    const yaml = generateInstanceComposeYaml(prodSpec);
    expect(yaml).toContain('$$REDIS_PASSWORD');
    expect(yaml).not.toMatch(/[^$]\$REDIS_PASSWORD/);
  });

  it('serves the Mercure hub over plain HTTP (TLS terminates at the edge)', () => {
    // Regression: without SERVER_NAME the dunglas/mercure Caddy auto-HTTPSes
    // with a self-minted local CA and 308-redirects plain HTTP, so backend
    // publishes to http://mercure/.well-known/mercure could never succeed.
    expect(svc(doc, 'mercure').image).toBe('dunglas/mercure:v1.1.9');
    expect(svc(doc, 'mercure').environment).toEqual({
      SERVER_NAME: ':80',
      MERCURE_TRUSTED_ISSUERS: 'https://tpfwb.internal',
      MERCURE_EXTRA_DIRECTIVES:
        'resource_identifier https://website1.example.ch/.well-known/mercure\n' +
        'public_urls http://website1.example.ch http://mercure',
    });
  });

  it('never inlines a raw secret value in the compose document', () => {
    const yaml = generateInstanceComposeYaml(prodSpec);
    // Compose only references env files / env vars; it must not contain literal secrets.
    expect(yaml).toContain('secrets/secrets.env');
    expect(yaml).not.toMatch(/APP_SECRET=\S/);
    expect(yaml).not.toContain('BEGIN ENCRYPTED PRIVATE KEY');
  });

  it('emits routing labels for the production domain', () => {
    const labels = svc(doc, 'frontend').labels as string[];
    expect(labels.join(' ')).toContain('Host(`website1.example.ch`)');
  });

  it('adds HSTS in production only', () => {
    const prodLabels = (svc(doc, 'frontend').labels as string[]) ?? [];
    expect(prodLabels).toContain('traefik.http.middlewares.website1-hsts.headers.stsSeconds=31536000');
    expect(prodLabels).toContain('traefik.http.routers.website1.middlewares=website1-hsts');
    expect(prodLabels.join(' ')).not.toContain('includeSubDomains');

    const localDoc = buildInstanceCompose({
      instanceId: 'localtest',
      mode: 'local',
      localPort: 8081,
      images,
    });
    const localLabels = (svc(localDoc, 'frontend').labels as string[] | undefined) ?? [];
    expect(localLabels).not.toContain('traefik.http.middlewares.localtest-hsts.headers.stsSeconds=31536000');
    expect(localLabels.join(' ')).not.toContain('hsts');
  });

  it('passes the aggregated safety guard', () => {
    expect(() => assertComposeSafe(doc)).not.toThrow();
  });

  it('serialises to YAML', () => {
    const yaml = generateInstanceComposeYaml(prodSpec);
    expect(yaml).toContain('tpfwb_website1');
    expect(yaml).toContain('mercure');
  });
});

describe('buildInstanceCompose (local)', () => {
  const doc = buildInstanceCompose({
    instanceId: 'localtest',
    mode: 'local',
    localPort: 8081,
    images,
  });

  it('publishes the frontend on a localhost port and includes Mailpit', () => {
    expect(svc(doc, 'frontend').ports).toEqual(['127.0.0.1:8081:3000']);
    expect(Object.keys(doc.services as object)).toContain('mailpit');
  });

  it('gives the local hub the issuer, its internal address and a cookie name for plain HTTP', () => {
    expect(svc(doc, 'mercure').image).toBe('dunglas/mercure:v1.1.9');
    expect(svc(doc, 'mercure').environment).toEqual({
      SERVER_NAME: ':80',
      MERCURE_TRUSTED_ISSUERS: 'https://tpfwb.internal',
      MERCURE_EXTRA_DIRECTIVES:
        'resource_identifier http://mercure/.well-known/mercure\n' +
        'public_urls http://mercure\n' +
        'cookie_name mercure_access_token',
    });
  });

  it('keeps the Mercure hub private in local mode (BFF subscribes internally)', () => {
    expect(svc(doc, 'mercure').networks).toEqual(['instance']);
    expect(svc(doc, 'mercure').labels).toBeUndefined();
    expect(svc(doc, 'mercure').ports).toBeUndefined();
  });

  it('still isolates networks/volumes per instance', () => {
    const volumes = doc.volumes as Record<string, { name: string }>;
    expect(volumes.mysql_data!.name).toBe('tpfwb_localtest_mysql_data');
    expect(findProxyNetworkViolations(doc)).toHaveLength(0);
  });
});

describe('engine-side bind sources (hostBindDir)', () => {
  // Docker Desktop / non-default mounts: the engine sees the state folder at a
  // different path than the manager container, so bind sources must be emitted
  // absolute from the ENGINE's point of view.
  const engineDir = '/run/desktop/mnt/host/d/tpfwb/instances/website1';
  const doc = buildInstanceCompose({ ...prodSpec, hostBindDir: engineDir });

  it('emits the JWT bind absolute for the engine on every Symfony service', () => {
    for (const name of ['backend', 'worker', 'scheduler']) {
      expect(svc(doc, name).volumes).toContain(`${engineDir}/secrets/jwt:/app/config/jwt:ro`);
    }
  });

  it('emits the /app/.env bind absolute for the engine too', () => {
    for (const name of ['backend', 'worker', 'scheduler']) {
      expect(svc(doc, name).volumes).toContain(`${engineDir}/.env:/app/.env:ro`);
    }
  });

  it('keeps env_file references relative (read client-side by the compose CLI)', () => {
    expect(svc(doc, 'backend').env_file).toEqual(['.env', 'secrets/secrets.env']);
  });

  it('still passes the aggregated safety guard', () => {
    expect(() => assertComposeSafe(doc)).not.toThrow();
  });

  it('default (no hostBindDir) keeps the relative bind — Linux production regression', () => {
    const plain = buildInstanceCompose(prodSpec);
    expect(svc(plain, 'backend').volumes).toContain('./secrets/jwt:/app/config/jwt:ro');
  });
});

describe('optional mobile-preview service', () => {
  const previewImages: InstanceImages = {
    ...images,
    mobilePreview: 'ghcr.io/x/tpfwb-mobile-preview:0.2.0@sha256:m',
  };

  it('is omitted entirely when the instance did not opt in', () => {
    // Default prodSpec carries no images.mobilePreview, so existing instances
    // get exactly the services they had before — the feature is purely additive.
    const doc = buildInstanceCompose(prodSpec);
    expect(Object.keys(doc.services as object)).not.toContain('mobile-preview');
  });

  describe('production', () => {
    const doc = buildInstanceCompose({ ...prodSpec, images: previewImages });

    it('edge-routes under /mobile-preview without exposing the private backend', () => {
      // The longer Host+PathPrefix rule outranks the frontend's bare Host()
      // (same mechanism as the Mercure router), so /mobile-preview lands here
      // while everything else falls through to the frontend. The backend gets
      // NO router of its own — the preview reaches it over the instance network.
      const labels = (svc(doc, 'mobile-preview').labels as string[]).join(' ');
      expect(labels).toContain('Host(`website1.example.ch`) && PathPrefix(`/mobile-preview`)');
      expect(labels).toContain(
        'traefik.http.services.website1-mobile-preview.loadbalancer.server.port=8080',
      );
      expect(labels).toContain(
        'traefik.http.routers.website1-mobile-preview.tls.certresolver=letsencrypt',
      );
      // The backend stays off the proxy network and routerless.
      expect(svc(doc, 'backend').networks).toEqual(['instance']);
      expect(svc(doc, 'backend').labels).toBeUndefined();
    });

    it('attaches to the proxy network yet still passes the edge-only guard', () => {
      expect(svc(doc, 'mobile-preview').networks).toEqual(['instance', 'tpfwb_proxy']);
      expect(findProxyNetworkViolations(doc)).toHaveLength(0);
      expect(() => assertComposeSafe(doc)).not.toThrow();
    });

    it('configures the proxy server via non-secret env and never loads the Symfony dotenv', () => {
      const preview = svc(doc, 'mobile-preview');
      expect(preview.environment).toEqual({
        PORT: '8080',
        TPFWB_PREVIEW_BASE_URL: '/mobile-preview',
        TPFWB_BACKEND_INTERNAL_URL: 'http://backend:8080',
      });
      // No env_file: the preview must never read .env / secrets.env.
      expect(preview.env_file).toBeUndefined();
      expect(preview.volumes ?? []).not.toContain('./.env:/app/.env:ro');
    });

    it('waits for the backend so the in-container API proxy target exists', () => {
      const deps = svc(doc, 'mobile-preview').depends_on as Record<string, { condition: string }>;
      expect(deps.backend).toEqual({ condition: 'service_started' });
    });
  });

  describe('local', () => {
    const doc = buildInstanceCompose({
      instanceId: 'localtest',
      mode: 'local',
      localPort: 8081,
      images: previewImages,
    });

    it('stays private because the frontend proxies the same-origin path', () => {
      const preview = svc(doc, 'mobile-preview');
      expect(preview.ports).toBeUndefined();
      expect(preview.labels).toBeUndefined();
      expect(preview.networks).toEqual(['instance']);
    });
  });
});

describe('resource limits', () => {
  it('applies optional memory/cpu limits and custom log rotation', () => {
    const doc = buildInstanceCompose({
      ...prodSpec,
      resources: { memoryLimitMb: 512, cpuLimit: 1, logMaxSizeMb: 20, logMaxFiles: 3 },
    });
    const deploy = svc(doc, 'backend').deploy as { resources: { limits: Record<string, string> } };
    expect(deploy.resources.limits.memory).toBe('512M');
    expect(deploy.resources.limits.cpus).toBe('1');
    const logging = svc(doc, 'backend').logging as { options: Record<string, string> };
    expect(logging.options['max-size']).toBe('20m');
  });
});
