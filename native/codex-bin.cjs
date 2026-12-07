// Locate a usable Codex CLI without following a broken symlink.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function resolveCodexBinary(env = process.env, home = os.homedir(), exists = fs.existsSync) {
  const candidates = [
    env.LEXILOOP_CODEX,
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    path.join(home, '.local/bin/codex'),
    path.join(home, '.npm-global/bin/codex')
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      // A missing or unreadable candidate is not a login failure by itself.
    }
  }
  return '';
}

module.exports = { resolveCodexBinary };
