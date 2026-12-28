// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnToFile } from './runner.js';

describe('spawnToFile', () => {
  let cwd: string;
  let outFile: string;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'tpfwb-runner-'));
    outFile = path.join(cwd, 'database.sql');
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('writes output larger than 32 MiB', async () => {
    // Regression (F806): the dump went through a 32 MiB in-memory buffer.
    const script =
      "const b = Buffer.alloc(1048576, 120); for (let i = 0; i < 40; i++) require('fs').writeSync(1, b)";
    await spawnToFile(process.execPath, ['-e', script], { cwd, outFile });
    expect((await stat(outFile)).size).toBe(41943040);
  });

  it('reports the exit code and the error output', async () => {
    const failing = spawnToFile(process.execPath, ['-e', "console.error('dump failed'); process.exit(3)"], {
      cwd,
      outFile,
    });
    await expect(failing).rejects.toThrow(/exited with code 3.*dump failed/s);
    await expect(stat(outFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
