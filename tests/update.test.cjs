'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The launcher quits 200 ms after starting the helper, so the helper has to live on by itself.
test('update helper runs after the launcher that started it is gone', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf update's-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'helper.log');
  const body = `
    const { load } = require(${JSON.stringify(path.join(__dirname, 'harness.cjs'))});
    const u = load('src/recflare/update.cjs', { electron: { app: {}, BrowserWindow: {} } });
    const s = u.helperScript({ log: ${JSON.stringify(log)}, pid: process.pid, setup: 'SETUP', dir: 'DIR', exe: 'EXE' });
    // the real beginning of the script; nothing is stopped, installed or opened
    u.runDetached(s.split('; ').slice(0, 3).join('; ') + "; Start-Sleep -Milliseconds 800; L 'still here'");
    setTimeout(() => process.exit(0), 200);`;
  const run = spawnSync(process.execPath, ['-e', body], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  for (let i = 0; i < 60 && !read().includes('still here'); i++) await new Promise((r) => setTimeout(r, 250));
  assert.match(read(), /helper start[\s\S]*still here/);
});
