// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashFile } from './shared.js';

describe('hashFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tpfwb-hash-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('hashes a file in pieces', async () => {
    const content = Buffer.alloc(5 * 1024 * 1024, 'x');
    const file = path.join(dir, 'uploads.tgz');
    await writeFile(file, content);

    expect(await hashFile(file)).toEqual({
      bytes: 5242880,
      sha256: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    });
  });
});
