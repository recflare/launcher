'use strict';
const { app, BrowserWindow, dialog, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const patches = require('./patches.cjs');
const listProcesses = require('../platform/processes.cjs');

const CLIENT = {
  url: 'https://s3.g.megas4.com/2koayuyiwxv4groxzwdbbxg43cwustavrkvfb/recflare/2026/client.zip',
  md5: '96512e70cfa1c2d0da5745740cba1472',
};
const STEAM = { app: '471710', depot: '471711', manifest: '8867414017562658247' };
const DEPOT_DOWNLOADER =
  'https://github.com/SteamRE/DepotDownloader/releases/download/DepotDownloader_3.4.0/DepotDownloader-windows-x64.zip';
const PATCH_REPO = 'recflare/patch-2026';
const PATCH_FALLBACK = 'v0.0.3';
const PATCH_INI = {
  ApiHost: 'https://ns.recflare.net',
  ServerDomain: 'recflare.net',
  VoiceKeyXml:
    '<RSAKeyValue><Modulus>nu7lFZqLX+siEI2U8/JihESmm4JrBVLsCHdS8NoAipq2NdJqVouOHQoxtFfJTG6u/+kx4wocnsQ1Ydk5AISyy0GQeweQOTLKlkXsR6on/DL7LqKWxWp3M+MG4kkyZROWh2OELCAudC902p8VSaXmEyH8i1Sid9YiKe0FaNsyzWE=</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>',
};
const OLD_INSTALLER_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{8E1D2A7B-6C43-4F0A-9B7E-3D5F80C21A96}_is1';
const MARKER = '.recflare-launcher.json';
const SYSTEM = process.env.SystemRoot || 'C:\\Windows';
const TAR = path.join(SYSTEM, 'System32', 'tar.exe');
const REG = path.join(SYSTEM, 'System32', 'reg.exe');

const defaultDir = () => path.join(path.parse(os.homedir()).root, 'Games', 'RecFlare');

// Judge an install folder before we write the game into it. 'block' = refuse, 'warn' = ask first,
// 'ok' = fine. Keeps people from dumping the game into a drive root, Windows/Program Files, the
// launcher's own data, or straight into Downloads/Desktop/Documents (which mixes the game files in
// with their own). Also warns when the folder already has unrelated files in it.
function pathCheck(dir) {
  const raw = String(dir ?? '').trim();
  if (!raw) return { level: 'block', reason: 'No folder was chosen.' };
  const abs = path.resolve(raw);
  const low = abs.toLowerCase().replace(/[\\/]+$/, '');
  const root = path.parse(abs).root;
  const suggestion = path.join(root || 'C:\\', 'Games', 'RecFlare');
  const under = (base) => {
    if (!base) return false;
    const b = String(base).toLowerCase().replace(/[\\/]+$/, '');
    return low === b || low.startsWith(b + '\\');
  };
  if (low === root.toLowerCase().replace(/[\\/]+$/, ''))
    return { level: 'block', reason: `That is the root of a drive. Pick a subfolder like ${suggestion}.` };
  if (under(SYSTEM)) return { level: 'block', reason: 'That is inside the Windows folder.' };
  for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432])
    if (under(pf))
      return { level: 'block', reason: `Program Files needs admin rights and can block the patch. Pick a normal folder like ${suggestion}.` };
  if (under(app.getPath('userData')))
    return { level: 'block', reason: "That is the launcher's own data folder." };
  const special = [];
  for (const k of ['downloads', 'desktop', 'documents', 'home']) {
    try { special.push(app.getPath(k)); } catch {}
  }
  const one = process.env.OneDrive || process.env.OneDriveConsumer || process.env.OneDriveCommercial;
  if (one) for (const sub of ['Desktop', 'Documents', 'Downloads']) special.push(path.join(one, sub));
  if (special.some((s) => low === String(s).toLowerCase().replace(/[\\/]+$/, '')))
    return { level: 'warn', reason: `Installing straight into this folder mixes the game files in with your own. Use a subfolder like ${path.join(abs, 'RecFlare')}.` };
  try {
    if (fs.existsSync(abs) && fs.readdirSync(abs).length > 0 && !isInstall(abs))
      return { level: 'warn', reason: 'That folder already has other files in it. Installing here puts RecFlare among them; an empty folder is safer.' };
  } catch {}
  return { level: 'ok', reason: '' };
}
const settingsFile = () => path.join(app.getPath('userData'), 'recflare-game.json');

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    return {};
  }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2));
  return next;
}

function isInstall(dir) {
  if (!dir) return false;
  const has = (f) => fs.existsSync(path.join(dir, f));
  // With extra patches, the patch files come and go: the patches folder says it is an install.
  return has('RecRoom.exe') && has('GameAssembly.dll') && (patches.enabled(dir) || (has('2026patch.dll') && has('RecRoomScreen.bat')));
}
function readMarker(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
  } catch {
    return {};
  }
}
function writeMarker(dir, patch) {
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ ...readMarker(dir), ...patch }, null, 2));
}

function run(file, args, options = {}) {
  return new Promise((resolve, reject) =>
    execFile(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout)),
    ),
  );
}

async function oldInstall() {
  let location = null;
  try {
    const out = await run(REG, ['query', OLD_INSTALLER_KEY, '/v', 'InstallLocation']);
    const m = /InstallLocation\s+REG_SZ\s+(.+)/.exec(out);
    if (m) location = m[1].trim().replace(/[\\/]+$/, '');
  } catch {
  }
  if (location && isInstall(location)) return { dir: location, registered: true };
  if (isInstall(defaultDir()) && fs.existsSync(path.join(defaultDir(), 'unins000.exe')))
    return { dir: defaultDir(), registered: false };
  return null;
}

let task = null;
function send(payload) {
  for (const w of BrowserWindow.getAllWindows())
    if (!w.isDestroyed()) w.webContents.send('RecFlareLauncher.event', { channel: 'game:progress', payload });
}
function progress(text, done, total) {
  send({ running: true, text, pct: total ? Math.min(100, (done / total) * 100) : undefined });
}

async function download(url, file, label) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`${label}: download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  let done = 0;
  let last = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    done += chunk.length;
    if (Date.now() - last > 250) {
      last = Date.now();
      progress(label, done, total);
    }
    if (task?.cancelled) body.destroy(new Error('Cancelled.'));
  });
  await pipeline(body, fs.createWriteStream(file));
}

async function md5(file) {
  const hash = crypto.createHash('md5');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

async function extract(zip, dir) {
  fs.mkdirSync(dir, { recursive: true });
  await run(TAR, ['-xf', zip, '-C', dir], { cwd: dir });
}

/** The newest RecFlare patch; `fallback` is what to answer when GitHub can't say. */
async function latestPatch(fallback = PATCH_FALLBACK) {
  try {
    const res = await fetch(`https://api.github.com/repos/${PATCH_REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
    });
    const tag = res.ok ? (await res.json()).tag_name : null;
    return /^v\d+\.\d+\.\d+$/.test(tag ?? '') ? tag : fallback;
  } catch {
    return fallback;
  }
}

function writePatchIni(dir) {
  const file = path.join(dir, '2026patch.ini');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : ['[config]'];
  for (const [key, value] of Object.entries(PATCH_INI)) {
    const at = lines.findIndex((l) => l.includes('=') && l.split('=')[0].trim().toLowerCase() === key.toLowerCase());
    if (at >= 0) lines[at] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  }
  while (lines.length && lines.at(-1) === '') lines.pop();
  fs.writeFileSync(file, lines.join('\r\n') + '\r\n', 'ascii');
}

async function installPatch(dir) {
  if (patches.enabled(dir)) await gameMustBeClosed();
  // without an answer from GitHub, the patch that is there: never an older one
  const version = await latestPatch(readMarker(dir).patch ?? PATCH_FALLBACK);
  const zip = path.join(dir, `RecFlare-2026Patch-${version}.zip`);
  await download(
    `https://github.com/${PATCH_REPO}/releases/download/${version}/2026Patch-${version}-x64.zip`,
    zip,
    'Downloading the RecFlare patch',
  );
  progress('Installing the RecFlare patch');
  try {
    if (!fs.existsSync(zip)) throw Object.assign(new Error('patch file removed'), { blocked: true });
    // With extra patches RecFlare's has a folder of its own, and the others are left alone.
    const own = patches.enabled(dir);
    const target = own ? patches.stagingDir(dir) : dir;
    const files = (await run(TAR, ['-tf', zip])).split(/\r?\n/).filter((f) => f && !f.endsWith('/'));
    await extract(zip, target);
    fs.writeFileSync(path.join(target, 'steam_appid.txt'), '480');
    patches.setIni(path.join(target, patches.INI), PATCH_INI);
    if (own) patches.updateRecFlare(dir, target);
    writeMarker(dir, { patch: version, patchFiles: files, patchedAt: new Date().toISOString() });
  } catch (error) {
    const text = `${error?.message ?? ''} ${error?.stderr ?? ''}`;
    if (error?.blocked || /virus|potentially unwanted|ENOENT|EPERM|EACCES|Operation did not complete|Error opening archive|Failed to open|Cannot open|cannot be opened|Truncated/i.test(text))
      throw Object.assign(
        new Error(
          'Windows Security blocked the RecFlare patch, so it was not updated. Windows flags the patch\'s Injector.exe. ' +
            'The patch comes from github.com/recflare/patch-2026.',
        ),
        { code: 'AV_BLOCKED' },
      );
    throw error;
  } finally {
    fs.rmSync(zip, { force: true });
  }
  return version;
}

async function fromMirror(dir) {
  const zip = path.join(dir, 'client.zip');
  if (!(fs.existsSync(zip) && (await md5(zip)) === CLIENT.md5)) {
    await download(CLIENT.url, zip, 'Downloading RecFlare');
    progress('Checking the download');
    if ((await md5(zip)) !== CLIENT.md5) {
      fs.rmSync(zip, { force: true });
      throw new Error('The downloaded game did not match the expected checksum. Try again.');
    }
  }
  progress('Unpacking RecFlare (this takes a few minutes)');
  await extract(zip, dir);
  fs.rmSync(zip, { force: true });
}

async function fromSteam(dir, username) {
  const tools = path.join(app.getPath('userData'), 'tools', 'DepotDownloader-3.4.0');
  const exe = path.join(tools, 'DepotDownloader.exe');
  if (!fs.existsSync(exe)) {
    const zip = path.join(app.getPath('temp'), 'DepotDownloader-3.4.0.zip');
    await download(DEPOT_DOWNLOADER, zip, 'Downloading the Steam downloader');
    await extract(zip, tools);
    fs.rmSync(zip, { force: true });
  }
  const args = ['-app', STEAM.app, '-depot', STEAM.depot, '-manifest', STEAM.manifest, '-remember-password', '-dir', dir];
  if (username) args.push('-username', username);
  else args.push('-qr');
  progress('Downloading from Steam: finish signing in in the window that opened');
  // DepotDownloader is a console app that must show a window: it prints the QR code and,
  // in username mode, prompts for the password and Steam Guard code on its own stdin.
  // Spawned with no console (stdio 'ignore') it ran invisibly and the user could never
  // complete sign-in, so launch it through `start "" /wait`, which gives it a real
  // console window; with /wait, cmd's exit code is DepotDownloader's own.
  await new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/c', 'start', '', '/wait', exe, ...args], {
      cwd: tools,
      windowsHide: false,
    });
    task.child = child;
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `The Steam download did not finish (exit code ${code}). Check that your sign-in worked and that Rec Room is in your Steam library.`,
            ),
          ),
    );
  });
}

async function job(kind, fn) {
  if (task) throw new Error('Something is already running.');
  task = { kind, cancelled: false };
  try {
    const result = await fn();
    send({ running: false, done: kind });
    return result;
  } catch (error) {
    send({ running: false, error: error.message, code: error.code ?? null });
    throw error;
  } finally {
    task = null;
  }
}

async function status() {
  const s = readSettings();
  const dir = s.folder && isInstall(s.folder) ? s.folder : null;
  return {
    installed: !!dir,
    folder: dir ?? s.folder ?? defaultDir(),
    patch: dir ? readMarker(dir).patch ?? null : null,
    patches: dir ? patches.list(dir) : [],
    selectedPatch: dir ? selectedPatch(dir) : null,
    running: task?.kind ?? null,
  };
}

/** The patch Play uses; null until a second one was added. One that is gone falls back to RecFlare's. */
function selectedPatch(dir) {
  const all = patches.list(dir);
  if (!all.length) return null;
  return (all.find((p) => p.id === readSettings().selectedPatch) ?? all.find((p) => p.recflare) ?? all[0]).id;
}
function installed() {
  const { folder } = readSettings();
  if (!folder || !isInstall(folder)) throw new Error('RecFlare is not installed.');
  return folder;
}
/** Files of a running game are locked: say so instead of failing halfway through a switch. */
async function gameMustBeClosed() {
  const running = await listProcesses().catch(() => []);
  if (running.some((p) => /^rec_?room(_release)?\.exe$/i.test(p.name)))
    throw new Error('Close the game first. Its patch can only be changed while it is closed.');
}
/** Put the chosen patch over the game, if it isn't there already. */
async function usePatch(dir, id) {
  if (!id || !patches.needsApply(dir, id)) return;
  await gameMustBeClosed();
  patches.apply(dir, id);
}

const av = require('./av.cjs');
function avFolder() {
  const s = readSettings();
  return s.folder && isInstall(s.folder) ? s.folder : s.folder || defaultDir();
}

function register(handle) {
  handle('gameStatus', () => status());
  handle('gameOldInstall', () => oldInstall());
  handle('gameDefaultFolder', () => defaultDir());

  handle('avStatus', async () => {
    const folder = avFolder();
    const remembered = (readSettings().avExcluded ?? []).some(
      (x) => folder.toLowerCase() === x || folder.toLowerCase().startsWith(x.replace(/\\+$/, '') + '\\'),
    );
    const live = remembered ? true : await av.isExcluded(folder);
    return { folder, excluded: remembered || live === true };
  });
  handle('avAddExclusion', async () => {
    const folder = avFolder();
    const ok = await av.addExclusion(folder);
    if (ok) {
      const list = new Set((readSettings().avExcluded ?? []).map((x) => x.toLowerCase()));
      list.add(folder.toLowerCase());
      writeSettings({ avExcluded: [...list] });
    }
    return ok;
  });

  handle('gameAdopt', (_e, dir) => {
    const folder = path.resolve(String(dir ?? ''));
    if (!isInstall(folder)) throw new Error('That folder does not have RecFlare in it.');
    writeSettings({ folder });
    return status();
  });

  handle('gamePathCheck', (_e, dir) => pathCheck(dir));

  handle('gameMove', (_e, dir) =>
    job('move', async () => {
      const from = readSettings().folder;
      if (!from || !isInstall(from)) throw new Error('There is no RecFlare install to move.');
      const to = path.resolve(String(dir ?? ''));
      if (to.toLowerCase() === path.resolve(from).toLowerCase()) return status();
      const check = pathCheck(to);
      if (check.level === 'block') throw new Error(check.reason);
      if (fs.existsSync(to) && fs.readdirSync(to).length > 0)
        throw new Error('Pick an empty folder (or a new one) to move RecFlare into.');
      progress('Moving RecFlare');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        await fs.promises.rename(from, to);
      } catch (error) {
        if (error.code !== 'EXDEV') throw error; // across drives: copy then delete the old copy
        await fs.promises.cp(from, to, { recursive: true });
        await fs.promises.rm(from, { recursive: true, force: true });
      }
      // Carry any Defender exclusion over to the new path so the patch isn't blocked after the move.
      const fromLow = path.resolve(from).toLowerCase();
      const av = (readSettings().avExcluded ?? []).map((x) => (x === fromLow ? to.toLowerCase() : x));
      writeSettings({ folder: to, avExcluded: av });
      return status();
    }),
  );

  handle('gameInstall', (_e, { folder, source, username } = {}) =>
    job('install', async () => {
      const dir = path.resolve(String(folder || defaultDir()));
      fs.mkdirSync(dir, { recursive: true });
      // installing over a folder that has extra patches: the game's own files go back first
      if (patches.enabled(dir)) patches.takeOff(dir);
      if (source === 'steam') await fromSteam(dir, String(username ?? '').trim());
      else await fromMirror(dir);
      await installPatch(dir);
      writeSettings({ folder: dir });
      return status();
    }),
  );

  handle('gameRepair', () =>
    job('repair', async () => {
      const { folder } = readSettings();
      if (!folder || !fs.existsSync(path.join(folder, 'RecRoom.exe')))
        throw new Error('RecFlare is not installed. Install it first.');
      await installPatch(folder);
      return status();
    }),
  );

  handle('gamePatchInfo', async () => {
    const { folder } = readSettings();
    if (!folder || !isInstall(folder)) return null;
    const installed = readMarker(folder).patch ?? null;
    const latest = await latestPatch(null);
    return { installed, latest, updateAvailable: !!latest && installed !== latest };
  });

  handle('gameNeedsPatch', async () => {
    const { folder } = readSettings();
    if (!folder || !isInstall(folder)) return false;
    // someone else's patch is what starts: RecFlare's can wait for the Update button
    const chosen = selectedPatch(folder);
    if (chosen && chosen !== patches.RECFLARE) return false;
    const latest = await latestPatch(null);
    return !!latest && readMarker(folder).patch !== latest;
  });

  handle('patchSelect', (_e, id) => {
    const folder = installed();
    if (!patches.list(folder).some((p) => p.id === id)) throw new Error('That patch is not there any more.');
    writeSettings({ selectedPatch: id });
    return status();
  });
  handle('patchAdd', (_e, options = {}) =>
    job('patch', async () => {
      const folder = installed();
      progress('Adding the patch');
      patches.folderName(options.name); // a bad name fails before anything moves
      patches.setup(folder, readMarker(folder).patchFiles);
      const added = await patches.add(folder, options, extract);
      writeSettings({ selectedPatch: added.id });
      return added;
    }),
  );
  handle('patchRemove', (_e, id) =>
    job('patch', async () => {
      const folder = installed();
      if (patches.list(folder).find((p) => p.id === id)?.active) await gameMustBeClosed();
      patches.remove(folder, id);
    }),
  );
  handle('patchOpenFolder', (_e, id) => shell.openPath(patches.folderOf(installed(), id)));
  handle('patchOpenSettings', (_e, id) => shell.openPath(path.join(patches.folderOf(installed(), id), patches.INI)));
  handle('pickZip', async (event, title) => {
    const { filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: String(title ?? 'Choose a .zip file'),
      properties: ['openFile'],
      filters: [{ name: 'Zip file', extensions: ['zip'] }],
    });
    return filePaths[0] ?? null;
  });

  handle('gamePlay', async (_e, { vr } = {}) => {
    const folder = installed();
    if (task) throw new Error('Something is already running.');
    await usePatch(folder, selectedPatch(folder));
    const bat = vr ? 'RecRoomVR.bat' : 'RecRoomScreen.bat';
    const child = spawn(path.join(SYSTEM, 'System32', 'cmd.exe'), ['/d', '/c', bat], {
      cwd: folder,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const grab = (d) => (log = (log + d.toString()).slice(-4000));
    child.stdout.on('data', grab);
    child.stderr.on('data', grab);
    child.on('error', (error) =>
      send({ running: false, error: `The game could not start: ${error.message}` }),
    );
    child.on('close', (code) => {
      if (!code) return;
      const line = log
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .at(-1);
      send({ running: false, error: line || `The game failed to start (exit code ${code}).` });
    });
  });

  handle('gameCancel', () => {
    if (!task) return;
    task.cancelled = true;
    try {
      task.child?.kill();
    } catch {
    }
  });

  handle('gameOpenFolder', async () => {
    const { folder } = readSettings();
    if (folder && fs.existsSync(folder)) await shell.openPath(folder);
  });

  handle('gameUninstall', async () => {
    const { folder } = readSettings();
    if (!folder || !isInstall(folder)) throw new Error('RecFlare is not installed.');
    await fs.promises.rm(folder, { recursive: true, force: true });
    writeSettings({ folder: null });
    return status();
  });

  handle('gameRetireOldInstaller', async () => {
    const old = await oldInstall();
    const removed = [];
    const links = [
      path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      app.getPath('desktop'),
    ].flatMap((d) => ['RecFlare (Desktop mode).lnk', 'RecFlare (VR).lnk'].map((n) => path.join(d, n)));
    for (const link of links)
      if (fs.existsSync(link)) {
        fs.rmSync(link, { force: true });
        removed.push(link);
      }
    if (old) {
      for (const f of ['unins000.exe', 'unins000.dat'])
        if (fs.existsSync(path.join(old.dir, f))) fs.rmSync(path.join(old.dir, f), { force: true });
      if (old.registered) await run(REG, ['delete', OLD_INSTALLER_KEY, '/f']).catch(() => {});
    }
    return { removed: removed.length, uninstallEntry: !!old?.registered };
  });
}

module.exports = { register, oldInstall, isInstall, extract };
