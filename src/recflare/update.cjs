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

const SYSTEM = process.env.SystemRoot || 'C:\\Windows';
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** What installs the update once this launcher is gone, and opens the new one. */
function helperScript({ log, pid, setup, dir, exe }) {
  return [
    `$ErrorActionPreference='Continue'`,
    `function L($m){try{Add-Content -LiteralPath ${quote(log)} -Value ("[{0}] {1}" -f (Get-Date -Format o),$m)}catch{}}`,
    `L 'helper start'`,
    `try{Stop-Process -Name 'RecFlare.Updater' -Force -ErrorAction SilentlyContinue}catch{}`,
    `try{Wait-Process -Id ${pid} -Timeout 30 -ErrorAction Stop}catch{L ('launcher pid: '+$_)}`,
    // A lingering launcher process keeps app.asar locked (so the silent install can't replace it)
    // AND holds the single-instance lock (so the relaunched copy just exits again). Waiting on the
    // main pid alone missed helper/zombie processes, so force every one gone before installing.
    `try{Get-Process -Name 'RecFlare Launcher' -ErrorAction SilentlyContinue|Stop-Process -Force -ErrorAction SilentlyContinue}catch{}`,
    `Start-Sleep -Milliseconds 500`,
    `$p=Start-Process -FilePath ${quote(setup)} -ArgumentList '/S',${quote('/D=' + dir)} -Wait -PassThru`,
    `L ('installer exit '+$p.ExitCode)`,
    `Start-Process -FilePath ${quote(exe)}`,
    `L 'relaunched'`,
  ].join('; ');
}

/**
 * Run a PowerShell script that outlives this process. `start` gives it a console of its own:
 * spawned directly with `detached`, powershell.exe has none and dies before its first line, which
 * is why launchers up to 0.2.14 closed on update, installed nothing and never opened again.
 */
function runDetached(script) {
  const ps = path.join(SYSTEM, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const line = `start "" /min "${ps}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  if (line.length > 8000) throw new Error('The update command is too long for Windows.');
  spawn(path.join(SYSTEM, 'System32', 'cmd.exe'), ['/d', '/s', '/c', `"${line}"`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    windowsVerbatimArguments: true,
  }).unref();
}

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
      if (canSelfUpdate()) {
        // An installed copy upgrades itself in place. The silent installer refuses to run while the
        // launcher or its updater is still running (and would abort), and the single-instance lock
        // means a relaunch fired too early just exits again — so nothing reopens. Hand it to a detached
        // PowerShell helper that first stops the updater and waits for THIS process to fully exit, then
        // runs the setup silently and opens the new launcher.
        const log = path.join(app.getPath('userData'), 'update-helper.log');
        runDetached(helperScript({ log, pid: process.pid, setup: file, dir: installDir(), exe }));
      } else {
        // A portable or dev copy has no install to upgrade, so just run the setup normally; it sets up a
        // proper, self-updating install and relaunches itself, and this copy steps aside.
        spawn(path.join(SYSTEM, 'System32', 'cmd.exe'), ['/d', '/s', '/c', `start "" "${file}"`], {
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

module.exports = { register, currentVersion, newer, helperScript, runDetached };
