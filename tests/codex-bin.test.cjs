const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveCodexBinary } = require('../native/codex-bin.cjs');

test('Codex lookup skips a broken symlink and uses the first real binary', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lexiloop-codex-'));
  const broken = path.join(root, 'broken');
  const real = path.join(root, 'real');
  fs.symlinkSync(path.join(root, 'missing'), broken);
  fs.writeFileSync(real, '#!/bin/sh\n');
  const found = resolveCodexBinary({ LEXILOOP_CODEX: broken }, root, fs.existsSync);
  assert.equal(found, '');
  assert.equal(resolveCodexBinary({ LEXILOOP_CODEX: real }, root, fs.existsSync), real);
});

test('Codex lookup finds a user-local install when Homebrew is absent', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lexiloop-home-'));
  const binary = path.join(home, '.local/bin/codex');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '#!/bin/sh\n');
  const exists = (candidate) => candidate === binary;
  assert.equal(resolveCodexBinary({}, home, exists), binary);
});
