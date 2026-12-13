'use strict';
/**
 * More than one patch for one game install. Nothing here runs until someone adds a second patch;
 * from then on every patch lives in its own folder and the chosen one is copied over the game:
 *
 *   <game>/patches/RecFlare Patch/    what the updater installs
 *   <game>/patches/<Name> Patch/      one per added patch, laid out like the game folder
 *   <game>/patches/Original Files/    game files the active patch replaced, put back when it goes
 *   <game>/patches/state.json         { active, files, done }: what is over the game right now
 *
 * A switch can be cut off at any point (a crash, a locked file) and the next one still ends right:
 * files are only deleted from the game once `files` says a patch put them there.
 */
const fs = require('node:fs');
const path = require('node:path');

const STORE = 'patches';
const RECFLARE = 'RecFlare Patch';
const ORIGINALS = 'Original Files';
const META = '.patch.json';
const INI = '2026patch.ini';
/** What starting the game needs. A patch that lacks one of these gets RecFlare's copy. */
const REQUIRED = ['2026patch.dll', 'Injector.exe', INI, 'RecRoomScreen.bat', 'RecRoomVR.bat', 'steam_appid.txt'];
const GAME_FILES = ['RecRoom.exe', 'GameAssembly.dll', 'UnityPlayer.dll'];
const NOT_PATCH = new Set([META, '.recflare-launcher.json', '2026patch.log']);
const CLOCK_SLACK = 2000;

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const at = (dir, ...rest) => path.join(dir, STORE, ...rest);
const stateFile = (dir) => at(dir, 'state.json');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}
const readState = (dir) => ({ active: null, files: [], done: false, ...readJson(stateFile(dir), {}) });

/** True once a second patch was added to this install. */
const enabled = (dir) => !!dir && fs.existsSync(stateFile(dir));

/** Every file below `root`, as paths relative to it. Links are left out: a patch is plain files. */
function walk(root, sub = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, sub), { withFileTypes: true })) {
    const rel = path.join(sub, entry.name);
    if (entry.isDirectory()) {
      // a patch may never reach into the patches folder itself
      if (!(sub === '' && same(entry.name, STORE))) out.push(...walk(root, rel));
    } else if (entry.isFile() && !(sub === '' && NOT_PATCH.has(entry.name.toLowerCase()))) out.push(rel);
  }
  return out;
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  const { atime, mtime } = fs.statSync(from);
  fs.utimesSync(to, atime, mtime);
}
const stat = (file) => fs.statSync(file, { throwIfNoEntry: false });
function sameBytes(a, b) {
  const x = stat(a);
  const y = stat(b);
  return !!x && !!y && x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b));
}

/** The patches of an install, RecFlare first. */
function list(dir) {
  if (!enabled(dir)) return [];
  const { active } = readState(dir);
  return fs
    .readdirSync(at(dir), { withFileTypes: true })
    .filter((e) => e.isDirectory() && / Patch$/.test(e.name))
    .map((e) => ({
      id: e.name,
      name: readJson(at(dir, e.name, META), {}).name || e.name.replace(/ Patch$/, ''),
      recflare: e.name === RECFLARE,
      active: e.name === active,
    }))
    .sort((a, b) => Number(b.recflare) - Number(a.recflare) || a.name.localeCompare(b.name));
}
/** A patch by the id the page sent: only ever one of `list`, never a path. */
function find(dir, id) {
  const hit = list(dir).find((p) => p.id === id);
  if (!hit) throw new Error('That patch is not there any more.');
  return hit;
}
const folderOf = (dir, id) => at(dir, find(dir, id).id);

/** "My server" → "My server Patch"; throws on a name Windows or this launcher can't use. */
function folderName(raw) {
  const name = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*patch$/i, '')
    .trim();
  if (!name) throw new Error('Give the patch a name.');
  if (name.length > 40) throw new Error('Use a name of 40 characters or fewer.');
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name) || name.startsWith('.'))
    throw new Error('A patch name can\'t start with a dot or use any of < > : " / \\ | ? *');
  if (same(name, 'RecFlare')) throw new Error('That name is taken by the RecFlare patch.');
  return { name, id: `${name} Patch` };
}

/** Set keys in a patch's settings file, keeping its comments and everything else. */
function setIni(file, values) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : ['[config]'];
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.includes('=') && same(l.split('=')[0].trim(), key));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  }
  while (lines.length && lines.at(-1) === '') lines.pop();
  fs.writeFileSync(file, lines.join('\r\n') + '\r\n', 'ascii');
}

/** "ns.example.com" or "http://localhost:8080" → the two settings that point the game at it. */
function serverSettings(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return {};
  const bad = () => new Error('Use a server address like https://ns.example.com or http://localhost:8080.');
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(text);
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `${local ? 'http' : 'https'}://${text}`);
  } catch {
    throw bad();
  }
  if (!/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username) throw bad();
  return { ApiHost: url.origin, ServerDomain: url.hostname.replace(/^ns\./, '') };
}
function voiceSettings(raw) {
  const key = String(raw ?? '').replace(/\s+/g, '');
  if (!key) return {};
  if (!/^<RSAKeyValue>.*<\/RSAKeyValue>$/.test(key)) throw new Error('The voice key should start with <RSAKeyValue>.');
  if (/<(D|P|Q|DP|DQ|InverseQ)>/.test(key))
    throw new Error('That is a private voice key. Keep it on the server and use the public one here.');
  return { VoiceKeyXml: key };
}

/* ---------- putting a patch over the game, and taking it off ---------- */

/** Settings edited in the game folder belong to the patch that is there: keep them with it. */
function keepSettings(dir, state) {
  if (!state.active || !state.done) return;
  for (const rel of state.files.filter((f) => /\.ini$/i.test(f))) {
    const live = path.join(dir, rel);
    const kept = at(dir, state.active, rel);
    const l = stat(live);
    const k = stat(kept);
    if (l && k && l.mtimeMs > k.mtimeMs + CLOCK_SLACK) copy(live, kept);
  }
}

/** Take the active patch off: its files go, the game's own come back. */
function takeOff(dir) {
  const state = readState(dir);
  const originals = at(dir, ORIGINALS);
  const replaced = fs.existsSync(originals) ? walk(originals) : [];
  for (const rel of state.files)
    if (!replaced.some((r) => same(r, rel))) fs.rmSync(path.join(dir, rel), { force: true });
  for (const rel of replaced) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.renameSync(path.join(originals, rel), path.join(dir, rel));
  }
  fs.rmSync(originals, { recursive: true, force: true });
  writeJson(stateFile(dir), { active: null, files: [], done: false });
}

function putOn(dir, id) {
  const from = at(dir, id);
  const files = walk(from);
  // First move every game file in the way aside, and only then say the rest is ours to delete.
  for (const rel of files) {
    const live = path.join(dir, rel);
    if (!fs.existsSync(live)) continue;
    const kept = at(dir, ORIGINALS, rel);
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.renameSync(live, kept);
  }
  writeJson(stateFile(dir), { active: id, files, done: false });
  for (const rel of files) copy(path.join(from, rel), path.join(dir, rel));
  writeJson(stateFile(dir), { active: id, files, done: true });
}

/** True when the game folder doesn't hold exactly this patch (another one, or its files changed). */
function needsApply(dir, id) {
  const state = readState(dir);
  if (state.active !== id || !state.done) return true;
  const files = walk(at(dir, id));
  if (files.length !== state.files.length || files.some((f) => !state.files.includes(f))) return true;
  return files.some((rel) => {
    const kept = stat(at(dir, id, rel));
    const live = stat(path.join(dir, rel));
    if (!live) return true;
    // settings edited in the game folder are newer, not wrong: keepSettings saves them
    if (/\.ini$/i.test(rel) && live.mtimeMs > kept.mtimeMs + CLOCK_SLACK) return false;
    return live.size !== kept.size || Math.abs(live.mtimeMs - kept.mtimeMs) > CLOCK_SLACK;
  });
}

/** Make the game folder hold this patch. `fresh`: the patch was just replaced, so its settings win. */
function apply(dir, id, { fresh = false } = {}) {
  find(dir, id);
  if (!fresh) keepSettings(dir, readState(dir));
  if (!fresh && !needsApply(dir, id)) return;
  takeOff(dir);
  putOn(dir, id);
}

/* ---------- adding, updating and removing ---------- */

/** First extra patch: give RecFlare's patch a folder of its own. `files` is what its updater installed. */
function setup(dir, files) {
  if (enabled(dir)) return;
  const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(dir, f)));
  if (missing.length) throw new Error(`The RecFlare patch is missing ${missing[0]}. Use Verify files, then try again.`);
  const wanted = [...REQUIRED];
  for (const f of (files ?? []).map((x) => path.normalize(x)))
    if (!wanted.some((w) => same(w, f)) && !f.startsWith('..') && !path.isAbsolute(f)) wanted.push(f);
  const there = wanted.filter((f) => stat(path.join(dir, f))?.isFile());
  fs.rmSync(at(dir, RECFLARE), { recursive: true, force: true });
  for (const rel of there) copy(path.join(dir, rel), at(dir, RECFLARE, rel));
  writeJson(stateFile(dir), { active: RECFLARE, files: there, done: true });
}

/** A download often wraps everything in one folder: step into it. */
function unwrap(root) {
  for (;;) {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory() || /^RecRoom_Data$/i.test(entries[0].name)) return root;
    root = path.join(root, entries[0].name);
  }
}

/**
 * Add a patch. `source` is a folder or a .zip with the patch's files laid out like the game folder;
 * without one it starts as a copy of RecFlare's. Whatever the game needs to start that the patch
 * doesn't bring comes from RecFlare's, and is remembered in `filled` so updates reach it.
 */
async function add(dir, { name: rawName, source, server, voiceKey } = {}, extract) {
  const { name, id } = folderName(rawName);
  if (list(dir).some((p) => same(p.id, id)) || fs.existsSync(at(dir, id)))
    throw new Error(`You already have a patch called ${name}.`);
  const ini = { ...serverSettings(server), ...voiceSettings(voiceKey) };
  const work = at(dir, '.adding');
  fs.rmSync(work, { recursive: true, force: true });
  try {
    const next = path.join(work, 'patch');
    fs.mkdirSync(next, { recursive: true });
    if (source) {
      let from = path.resolve(String(source));
      const info = stat(from);
      if (!info) throw new Error('That patch file or folder is not there any more.');
      if (!info.isDirectory()) {
        if (!/\.zip$/i.test(from)) throw new Error('Pick a .zip file or a folder.');
        await extract(from, path.join(work, 'zip'));
        from = path.join(work, 'zip');
      } else {
        const inside = path.relative(from, dir);
        if (!inside.startsWith('..') && !path.isAbsolute(inside))
          throw new Error('That folder has RecFlare in it. Pick the folder with only the patch.');
      }
      from = unwrap(from);
      if (GAME_FILES.every((f) => fs.existsSync(path.join(from, f))))
        throw new Error('That is a whole game folder. Pick a folder or .zip with only the files your patch adds or replaces.');
      const files = walk(from);
      if (!files.length) throw new Error('There are no files in there.');
      for (const rel of files) copy(path.join(from, rel), path.join(next, rel));
    }
    const filled = REQUIRED.filter((f) => !fs.existsSync(path.join(next, f)));
    for (const f of filled) copy(at(dir, RECFLARE, f), path.join(next, f));
    if (Object.keys(ini).length) setIni(path.join(next, INI), ini);
    writeJson(path.join(next, META), { name, filled, addedAt: new Date().toISOString() });
    fs.renameSync(next, at(dir, id));
    return { id, name, filled };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function remove(dir, id) {
  const patch = find(dir, id);
  if (patch.recflare) throw new Error("The RecFlare patch can't be removed.");
  if (patch.active) apply(dir, RECFLARE);
  fs.rmSync(at(dir, id), { recursive: true, force: true });
}

/** Where the updater unpacks a new RecFlare patch before it replaces the old one. */
function stagingDir(dir) {
  const staging = at(dir, '.recflare-new');
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  return staging;
}

/**
 * The updater's new RecFlare patch takes its folder. Other patches keep their own files; only the
 * copies of RecFlare's they were filled in with, and nobody changed since, move on with it.
 */
function updateRecFlare(dir, staging) {
  const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(staging, f)));
  if (missing.length) throw Object.assign(new Error(`${missing[0]} was removed`), { blocked: true });
  const old = at(dir, RECFLARE);
  for (const patch of list(dir).filter((p) => !p.recflare)) {
    const { filled = [] } = readJson(at(dir, patch.id, META), {});
    for (const f of filled)
      if (f !== INI && REQUIRED.includes(f) && sameBytes(at(dir, patch.id, f), path.join(old, f)))
        copy(path.join(staging, f), at(dir, patch.id, f));
  }
  const { active } = readState(dir);
  fs.rmSync(old, { recursive: true, force: true });
  fs.renameSync(staging, old);
  const now = active && list(dir).some((p) => p.id === active) ? active : RECFLARE;
  // always put it on again; only RecFlare's own settings are the updater's to overwrite
  if (now !== RECFLARE) keepSettings(dir, readState(dir));
  apply(dir, now, { fresh: true });
}

module.exports = {
  RECFLARE, INI, REQUIRED, enabled, list, folderOf, folderName, setIni, serverSettings, voiceSettings,
  unwrap, needsApply, apply, takeOff, setup, add, remove, stagingDir, updateRecFlare,
};
