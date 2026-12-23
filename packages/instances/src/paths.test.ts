// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest';
import { instanceDirectories, instancePaths } from './paths.js';

describe('instanceDirectories', () => {
  it('creates five instance folders and none named plugins (F73)', () => {
    const dirs = instanceDirectories(instancePaths('website1', '/opt/tpfwb'));
    expect(dirs.some((entry) => entry.endsWith('plugins'))).toBe(false);
    expect(dirs).toHaveLength(5);
  });
});
