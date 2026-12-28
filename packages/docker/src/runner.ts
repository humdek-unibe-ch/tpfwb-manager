// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * Thin abstraction over `docker compose`. The decision logic lives in the
 * other packages and is tested without Docker; this is the side-effecting
 * boundary. Every invocation passes through {@link assertSafeComposeArgs}.
 */
import { execFile, spawn } from 'node:child_process';
import { open, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { assertSafeComposeArgs } from './guards.js';

const execFileAsync = promisify(execFile);

export interface ComposeResult {
  stdout: string;
  stderr: string;
}

export interface ComposeRunner {
  run(cwd: string, args: string[]): Promise<ComposeResult>;
  /** Writes the command's stdout to `outFile`: for output of any size, such as a dump. */
  runToFile(cwd: string, args: string[], outFile: string): Promise<void>;
}

/**
 * Runs a command with its stdout going straight into `outFile`, so the size of
 * the output never matters. Throws with the exit code and the end of stderr,
 * and deletes `outFile`, when the command fails.
 */
export async function spawnToFile(
  command: string,
  args: string[],
  opts: { cwd: string; outFile: string },
): Promise<void> {
  const out = await open(opts.outFile, 'w');
  let done = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { cwd: opts.cwd, stdio: ['ignore', out.fd, 'pipe'] });
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-8192);
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} ${args[0] ?? ''} exited with code ${String(code)}: ${stderr.trim()}`));
      });
    });
    done = true;
  } finally {
    await out.close();
    // Half a dump is of no use and may have filled the disk.
    if (!done) await rm(opts.outFile, { force: true });
  }
}

/** Runs the real `docker compose` binary. */
export class RealComposeRunner implements ComposeRunner {
  async run(cwd: string, args: string[]): Promise<ComposeResult> {
    assertSafeComposeArgs(args);
    const { stdout, stderr } = await execFileAsync('docker', ['compose', ...args], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { stdout, stderr };
  }

  async runToFile(cwd: string, args: string[], outFile: string): Promise<void> {
    assertSafeComposeArgs(args);
    await spawnToFile('docker', ['compose', ...args], { cwd, outFile });
  }
}

/** Records invocations instead of executing them; used by tests and dry-runs. */
export class RecordingComposeRunner implements ComposeRunner {
  readonly calls: { cwd: string; args: string[] }[] = [];
  constructor(private readonly responder?: (args: string[]) => ComposeResult) {}
  async run(cwd: string, args: string[]): Promise<ComposeResult> {
    assertSafeComposeArgs(args);
    this.calls.push({ cwd, args });
    return this.responder?.(args) ?? { stdout: '', stderr: '' };
  }
  async runToFile(cwd: string, args: string[], outFile: string): Promise<void> {
    const { stdout } = await this.run(cwd, args);
    await writeFile(outFile, stdout);
  }
}

export const composeCommands = {
  upDetached: (): string[] => ['up', '-d'],
  /** Note: never `-v`. Volumes (DB/uploads/plugins) must survive. */
  down: (): string[] => ['down'],
  /** Stop containers without removing them (used by the disable flow). */
  stop: (): string[] => ['stop'],
  /** Stop / start only the named services (used to quiesce writers during a backup). */
  stopServices: (services: readonly string[]): string[] => ['stop', ...services],
  startServices: (services: readonly string[]): string[] => ['start', ...services],
  restart: (): string[] => ['restart'],
  pull: (): string[] => ['pull'],
  /** Pull a single service's image (used by the frontend-only update). */
  pullService: (service: string): string[] => ['pull', service],
  /**
   * Recreate a single service without touching its dependencies. Used by the
   * frontend-only update to swap just the frontend container after its image
   * tag changed, leaving backend/worker/scheduler/db running untouched.
   */
  upService: (service: string): string[] => ['up', '-d', '--no-deps', service],
  ps: (): string[] => ['ps', '--format', 'json'],
  logs: (tail = 200): string[] => ['logs', '--no-color', `--tail=${tail}`],
} as const;
