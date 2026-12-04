'use strict';
const { app, BrowserWindow } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { isIntegrated } = require('../platform/installation.cjs');

const REPO = 'recflare/launcher';
const SETUP = 'RecFlareLauncher-Setup.exe';

function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'recflare-version.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
const installDir = () => path.dirname(app.getPath('exe'));
const canSelfUpdate = () => process.platform === 'win32' && isIntegrated(installDir());

function send(payload) {
  for (const w of BrowserWindow.getAllWindows())
    if (!w.isDestroyed()) w.webContents.send('RecFlareLauncher.event', { channel: 'launcher:update', payload });
}

async function latestRelease() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`Could not check for launcher updates (HTTP ${res.status}).`);
  const release = await res.json();
  const asset = (name) => (release.assets ?? []).find((a) => a.name === name)?.browser_download_url;
  return {
    version: String(release.tag_name ?? '').replace(/^v/, ''),
    notes: String(release.body ?? ''),
    url: release.html_url,
    setup: asset(SETUP),
    sha: asset(`${SETUP}.sha256`),
  };
}

let busy = false;

function register(handle) {
  handle('launcherVersion', () => ({ version: currentVersion(), canSelfUpdate: canSelfUpdate() }));

  handle('launcherCheckUpdate', async () => {
    const current = currentVersion();
    const latest = await latestRelease();
    return {
      current,
      latest: latest.version,
      available: !!latest.version && newer(latest.version, current) && !!latest.setup && !!latest.sha,
      notes: latest.notes,
      url: latest.url,
      canSelfUpdate: canSelfUpdate(),
    };
  });

  handle('launcherInstallUpdate', async () => {
    if (busy) throw new Error('The update is already downloading.');
    busy = true;
    try {
      const latest = await latestRelease();
      if (!latest.setup || !latest.sha || !newer(latest.version, currentVersion()))
        throw new Error('There is no newer launcher to install.');
      const expected = (await (await fetch(latest.sha)).text()).trim().split(/\s+/)[0].toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('The update has no valid checksum.');

      const file = path.join(app.getPath('temp'), `RecFlareLauncher-Setup-${latest.version}.exe`);
      const res = await fetch(latest.setup, { redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`The update did not download (HTTP ${res.status}).`);
      const total = Number(res.headers.get('content-length')) || 0;
      let done = 0;
      let last = 0;
      const hash = crypto.createHash('sha256');
      const body = Readable.fromWeb(res.body);
      body.on('data', (chunk) => {
        hash.update(chunk);
        done += chunk.length;
        if (Date.now() - last > 250) {
          last = Date.now();
          send({ downloading: true, pct: total ? (done / total) * 100 : undefined });
        }
      });
      await pipeline(body, fs.createWriteStream(file));
      if (hash.digest('hex') !== expected) {
        fs.rmSync(file, { force: true });
        throw new Error('The downloaded update did not match its checksum, so it was not installed.');
      }
      send({ downloading: false, installing: true });

      const exe = app.getPath('exe');
      const system = process.env.SystemRoot || 'C:\\Windows';
      if (canSelfUpdate()) {
        // An installed copy upgrades itself in place. The silent installer refuses to run while the
        // launcher or its updater is still running (and would abort), and the single-instance lock
        // means a relaunch fired too early just exits again — so nothing reopens. Hand it to a detached
        // PowerShell helper that first stops the updater and waits for THIS process to fully exit, then
        // runs the setup silently and opens the new launcher.
        const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
        const ps = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const log = path.join(app.getPath('userData'), 'update-helper.log');
        const script = [
          `$ErrorActionPreference='Continue'`,
          `function L($m){try{Add-Content -LiteralPath ${q(log)} -Value ("[{0}] {1}" -f (Get-Date -Format o),$m)}catch{}}`,
          `L 'helper start'`,
          `try{Stop-Process -Name 'RecFlare.Updater' -Force -ErrorAction SilentlyContinue}catch{}`,
          `try{Wait-Process -Id ${process.pid} -Timeout 30 -ErrorAction Stop}catch{L ('launcher pid still running: '+$_)}`,
          // A lingering launcher process keeps app.asar locked (so the silent install can't
          // replace it) AND holds the single-instance lock (so the relaunched copy just exits
          // again) — the two ways an update looks like it "did nothing / never reopened".
          // Waiting on the main pid alone missed helper/zombie processes, so force every
          // launcher process gone before installing.
          `try{Get-Process -Name 'RecFlare Launcher' -ErrorAction SilentlyContinue|Stop-Process -Force -ErrorAction SilentlyContinue}catch{}`,
          `Start-Sleep -Milliseconds 500`,
          `$p=Start-Process -FilePath ${q(file)} -ArgumentList '/S',${q('/D=' + installDir())} -Wait -PassThru`,
          `L ('installer exit '+$p.ExitCode)`,
          `Start-Process -FilePath ${q(exe)}`,
          `L 'relaunched'`,
        ].join('; ');
        spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
      } else {
        // A portable or dev copy has no install to upgrade, so just run the setup normally; it sets up a
        // proper, self-updating install and relaunches itself, and this copy steps aside.
        const cmd = path.join(system, 'System32', 'cmd.exe');
        spawn(cmd, ['/d', '/s', '/c', `start "" "${file}"`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        }).unref();
      }
      setTimeout(() => app.quit(), 200);
    } finally {
      busy = false;
    }
  });
}

module.exports = { register, currentVersion, newer };
