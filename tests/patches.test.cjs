'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const patches = require('../src/recflare/patches.cjs');
const { store, setServer, MARK } = require('../src/recflare/templates.cjs');
const { holdUnityLock } = require('./harness.cjs');
const { repairDevelopmentProject } = require('../src/platform/routing-repair.cjs');

const put = (root, files) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
};
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const BUNDLE = path.join('RecRoom_Data', 'StreamingAssets', 'a.bundle');
const patchFiles = (v) => ({
  '2026patch.dll': `dll ${v}`, 'Injector.exe': `inj ${v}`, 'RecRoomScreen.bat': 'screen', 'RecRoomVR.bat': 'vr',
  'steam_appid.txt': '480', '2026patch.ini': '; keep me\r\n[config]\r\nApiHost=https://ns.recflare.net\r\nServerDomain=recflare.net\r\n',
});
function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-patches-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function game(t) {
  const dir = path.join(temp(t), 'game');
  put(dir, { 'RecRoom.exe': 'game', 'GameAssembly.dll': 'asm', 'UnityPlayer.dll': 'unity', [BUNDLE]: 'original bundle', ...patchFiles(1) });
  return dir;
}
/** Make a file look edited later, past the clock slack. */
const touch = (file, text) => {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
};
const tree = (root, sub = '') =>
  fs.readdirSync(path.join(root, sub), { withFileTypes: true }).flatMap((e) =>
    e.name === 'patches' ? [] : e.isDirectory() ? tree(root, path.join(sub, e.name)) : [path.join(sub, e.name)]).sort();

test('patches: nothing changes until a second one is added', (t) => {
  const dir = game(t);
  assert.equal(patches.enabled(dir), false);
  assert.deepEqual(patches.list(dir), []);
  assert.equal(fs.existsSync(path.join(dir, 'patches')), false);
});

test("patches: one without files starts from RecFlare's, pointed at its own server", async (t) => {
  const dir = game(t);
  patches.setup(dir);
  const { id } = await patches.add(dir, { name: ' My  server patch ', server: 'localhost:8080' });
  assert.equal(id, 'My server Patch');
  assert.deepEqual(patches.list(dir).map((p) => [p.name, p.active]), [['RecFlare', true], ['My server', false]]);
  const ini = read(dir, 'patches', id, '2026patch.ini');
  assert.ok(ini.startsWith('; keep me\r\n'));
  assert.match(ini, /ApiHost=http:\/\/localhost:8080\r\nServerDomain=localhost\r\n/);
  patches.apply(dir, id);
  assert.match(read(dir, '2026patch.ini'), /localhost/);
  patches.apply(dir, patches.RECFLARE);
  assert.match(read(dir, '2026patch.ini'), /ns\.recflare\.net/);
});

test("patches: asset bundles replace the game's and the originals come back", async (t) => {
  const dir = game(t);
  const before = tree(dir);
  const src = path.join(temp(t), 'download');
  // wrapped in one folder, the way a zip usually is
  put(path.join(src, 'my-patch-1.0'), { [BUNDLE]: 'modded', 'RecRoom_Data/StreamingAssets/new.bundle': 'added', '2026patch.dll': 'their dll' });
  patches.setup(dir);
  const { id, filled } = await patches.add(dir, { name: 'Dev', source: src });
  assert.ok(!filled.includes('2026patch.dll') && filled.includes('Injector.exe'));
  patches.apply(dir, id);
  assert.equal(read(dir, BUNDLE), 'modded');
  assert.equal(read(dir, '2026patch.dll'), 'their dll');
  patches.apply(dir, patches.RECFLARE);
  assert.equal(read(dir, BUNDLE), 'original bundle');
  assert.equal(read(dir, '2026patch.dll'), 'dll 1');
  assert.deepEqual(tree(dir), before);
});

test("patches: an update of RecFlare's leaves another patch's own files alone", async (t) => {
  const dir = game(t);
  const src = path.join(temp(t), 'p');
  put(src, { '2026patch.dll': 'their dll', 'RecRoom_Data/x.bundle': 'x' });
  patches.setup(dir);
  const { id } = await patches.add(dir, { name: 'Dev', source: src, server: 'https://ns.dev.example' });
  patches.apply(dir, id);
  const staging = patches.stagingDir(dir);
  put(staging, patchFiles(2));
  patches.updateRecFlare(dir, staging);
  assert.equal(patches.list(dir).find((p) => p.active).id, id, 'still the chosen patch');
  assert.equal(read(dir, '2026patch.dll'), 'their dll');
  assert.equal(read(dir, 'patches', id, 'Injector.exe'), 'inj 2', 'the copy borrowed from RecFlare moved on');
  patches.apply(dir, id);
  assert.equal(read(dir, 'Injector.exe'), 'inj 2');
  assert.match(read(dir, '2026patch.ini'), /ns\.dev\.example/);
  patches.apply(dir, patches.RECFLARE);
  assert.equal(read(dir, '2026patch.dll'), 'dll 2');
  assert.match(read(dir, '2026patch.ini'), /ns\.recflare\.net/);
});

test('patches: an update with files missing (antivirus) keeps the old patch', async (t) => {
  const dir = game(t);
  patches.setup(dir);
  const staging = patches.stagingDir(dir);
  put(staging, patchFiles(2));
  fs.rmSync(path.join(staging, 'Injector.exe'));
  assert.throws(() => patches.updateRecFlare(dir, staging), (e) => e.blocked === true);
  assert.equal(read(dir, 'patches', patches.RECFLARE, 'Injector.exe'), 'inj 1');
});

test('patches: settings edited in either place are kept, changed files are picked up', async (t) => {
  const dir = game(t);
  patches.setup(dir);
  const { id } = await patches.add(dir, { name: 'Dev' });
  patches.apply(dir, id);
  assert.equal(patches.needsApply(dir, id), false);
  touch(path.join(dir, '2026patch.ini'), 'edited in the game folder');
  patches.apply(dir, patches.RECFLARE);
  assert.equal(read(dir, 'patches', id, '2026patch.ini'), 'edited in the game folder');
  patches.apply(dir, id);
  touch(path.join(dir, 'patches', id, '2026patch.dll'), 'rebuilt dll');
  assert.equal(patches.needsApply(dir, id), true);
  patches.apply(dir, id);
  assert.equal(read(dir, '2026patch.dll'), 'rebuilt dll');
});

test('patches: a switch cut off halfway never loses a game file', async (t) => {
  const dir = game(t);
  const src = path.join(temp(t), 'p');
  put(src, { [BUNDLE]: 'modded' });
  patches.setup(dir);
  const { id } = await patches.add(dir, { name: 'Dev', source: src });
  const real = { renameSync: fs.renameSync, copyFileSync: fs.copyFileSync };
  for (const fn of Object.keys(real))
    for (let dies = 1; dies < 12; dies++) {
      patches.apply(dir, patches.RECFLARE);
      let n = 0;
      fs[fn] = (...args) => {
        if (++n === dies) throw new Error('cut off');
        return real[fn](...args);
      };
      try {
        patches.apply(dir, id);
      } catch (e) {
        assert.equal(e.message, 'cut off');
      } finally {
        fs[fn] = real[fn];
      }
      patches.apply(dir, patches.RECFLARE);
      assert.equal(read(dir, BUNDLE), 'original bundle', `${fn} #${dies}`);
      assert.equal(read(dir, '2026patch.dll'), 'dll 1', `${fn} #${dies}`);
    }
});

test("patches: removing the one in use goes back to RecFlare's, which stays", async (t) => {
  const dir = game(t);
  patches.setup(dir);
  const { id } = await patches.add(dir, { name: 'Dev', server: 'dev.example' });
  patches.apply(dir, id);
  patches.remove(dir, id);
  assert.match(read(dir, '2026patch.ini'), /ns\.recflare\.net/);
  assert.deepEqual(patches.list(dir).map((p) => p.id), [patches.RECFLARE]);
  assert.throws(() => patches.remove(dir, patches.RECFLARE), /can't be removed/);
  assert.throws(() => patches.remove(dir, '..\\..'), /not there/);
});

test('patches: refuses bad names, addresses, private keys and whole game folders', async (t) => {
  const dir = game(t);
  patches.setup(dir);
  for (const name of ['', 'RecFlare', 'recflare patch', 'a/b', '..', 'x'.repeat(41)])
    await assert.rejects(patches.add(dir, { name }), undefined, name);
  await patches.add(dir, { name: 'Dev' });
  await assert.rejects(patches.add(dir, { name: 'dev' }), /already have/);
  await assert.rejects(patches.add(dir, { name: 'B', source: dir }), /RecFlare in it/);
  await assert.rejects(patches.add(dir, { name: 'B', source: game(t) }), /whole game folder/);
  for (const bad of ['http://x/path', 'ftp://x', 'a b']) assert.throws(() => patches.serverSettings(bad), /server address/);
  assert.throws(() => patches.voiceSettings('<RSAKeyValue><Modulus>a</Modulus><D>b</D></RSAKeyValue>'), /private/);
  assert.deepEqual(patches.serverSettings('ns.dev.example'), { ApiHost: 'https://ns.dev.example', ServerDomain: 'dev.example' });
  assert.deepEqual(patches.list(dir).map((p) => p.name), ['RecFlare', 'Dev']);
});

const INI = 'ProjectSettings/RecRoomStudioPatch.ini';
const project = { 'Assets/a.txt': 'a', 'Packages/manifest.json': '{}', [INI]: '[Launcher]\nUseInstalledTemplate=0\n\n[Network]\nServerUrl=https://ns.recflare.net\nWebUrl=\n' };

test('templates: a project follows the one it is given and can come back to RecFlare', async (t) => {
  const root = temp(t);
  put(path.join(root, 'src', 'RecRoomStudio', 'ProjectTemplate'), { ...project, 'Library/cache.bin': 'big' });
  const templates = store(path.join(root, 'store'));
  const { id } = await templates.add({ name: 'Dev template', source: path.join(root, 'src'), server: 'localhost:9000' });
  const [entry] = templates.list();
  assert.deepEqual([entry.id, entry.name, entry.server, entry.files], ['Dev Template', 'Dev', 'http://localhost:9000', true]);
  assert.ok(fs.existsSync(path.join(templates.filesOf(entry), 'Assets/a.txt')));
  assert.ok(!fs.existsSync(path.join(templates.filesOf(entry), 'Library')));
  const mine = path.join(root, 'mine');
  put(mine, project);
  assert.equal(templates.of(mine), null);
  templates.attach(mine, id);
  assert.match(read(mine, INI), /^ServerUrl=http:\/\/localhost:9000$/m);
  put(path.join(mine, 'Temp'), { UnityLockfile: '' });
  const release = await holdUnityLock(t, mine);
  templates.attach(mine, id);
  assert.throws(() => templates.attach(mine, null), /Close the project/, 'an open project is never switched');
  await release();
  assert.ok(fs.existsSync(path.join(mine, 'Temp', 'UnityLockfile')), 'left behind, as after a Unity crash');
  templates.remove(id);
  assert.equal(templates.of(mine).name, 'Dev', 'the project outlives its template');
  templates.attach(mine, null);
  assert.match(read(mine, INI), /^ServerUrl=https:\/\/ns\.recflare\.net$/m);
  assert.equal(templates.of(mine), null);
  assert.throws(() => templates.attach(mine, '..'), /not there/);
});

test('templates: one can be only a server; one that is neither is refused', async (t) => {
  const root = temp(t);
  const templates = store(path.join(root, 'store'));
  await templates.add({ name: 'Dev', server: 'ns.dev.example' });
  assert.equal(templates.filesOf(templates.list()[0]), null);
  await assert.rejects(templates.add({ name: 'None' }), /server address/);
  put(path.join(root, 'junk'), { 'readme.txt': 'x' });
  await assert.rejects(templates.add({ name: 'Junk', source: path.join(root, 'junk') }), /not a Studio template/);
  assert.equal(setServer('[A]\nServerUrl=1\n[Network]\nServerUrl=2', 'X'), '[A]\nServerUrl=1\n[Network]\nServerUrl=X');
});

test('templates: routing repair leaves a project with its own template alone', (t) => {
  const dir = path.join(temp(t), 'p');
  put(dir, { ...project, [INI]: '[Network]\nServerUrl=https://ns.dev.proot.app\n', [MARK]: '{"id":"Dev Template","name":"Dev"}' });
  assert.deepEqual(repairDevelopmentProject(dir), []);
  assert.match(read(dir, INI), /dev\.proot\.app/);
  fs.rmSync(path.join(dir, MARK));
  assert.equal(repairDevelopmentProject(dir).length, 1);
});
