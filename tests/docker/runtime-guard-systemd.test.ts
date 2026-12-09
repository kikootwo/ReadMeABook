/**
 * Component: Unified image runtime guard (systemd, dbus and machine ID check) — Tests
 * Documentation: documentation/deployment/unified.md
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { systemdLeftovers } = require('../../docker/unified/runtime-guard.js') as {
  systemdLeftovers: (root?: string) => string[];
};

let root: string;

const put = (rel: string, content: string) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-guard-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('runtime guard: no systemd, dbus or machine ID', () => {
  it('passes on a clean image', () => {
    expect(systemdLeftovers(root)).toEqual([]);
  });

  it('passes when /etc/machine-id exists but is empty', () => {
    put('etc/machine-id', '');
    expect(systemdLeftovers(root)).toEqual([]);
  });

  it('fails when /etc/machine-id is not empty', () => {
    put('etc/machine-id', '0123456789abcdef0123456789abcdef\n');
    expect(systemdLeftovers(root)).toEqual(['/etc/machine-id is not empty (a machine ID is baked into the image)']);
  });

  it('fails when /var/lib/dbus/machine-id is not empty', () => {
    put('var/lib/dbus/machine-id', '0123456789abcdef0123456789abcdef\n');
    expect(systemdLeftovers(root)).toEqual([
      '/var/lib/dbus/machine-id is not empty (a machine ID is baked into the image)',
    ]);
  });

  it('fails when /usr/lib/systemd/systemd exists', () => {
    put('usr/lib/systemd/systemd', 'ELF');
    expect(systemdLeftovers(root)).toEqual(['/usr/lib/systemd/systemd exists (full systemd or dbus is installed)']);
  });

  it('fails when /usr/bin/dbus-daemon exists', () => {
    put('usr/bin/dbus-daemon', 'ELF');
    expect(systemdLeftovers(root)).toEqual(['/usr/bin/dbus-daemon exists (full systemd or dbus is installed)']);
  });
});
