'use strict';
/**
 * Studio templates for other servers. A Studio project carries its own copy of the template it was
 * made from (the Studio packages, and ProjectSettings/RecRoomStudioPatch.ini with the server in it),
 * and opening it under another template changes only which server it is connected to (`attach`).
 *
 *   <userData>/studio-templates/<Name> Template/template.json   { name, server, files, addedAt }
 *   <userData>/studio-templates/<Name> Template/ProjectTemplate/  only for a template with its own files
 *
 * A template without files is RecFlare's installed template pointed at another server, so it follows
 * RecFlare's Studio updates by itself.
 */
const fs = require('node:fs');
const path = require('node:path');
const { folderName, serverSettings, unwrap } = require('./patches.cjs');
const { repairText } = require('../platform/routing-repair.cjs');

const INI = path.join('ProjectSettings', 'RecRoomStudioPatch.ini');
/** In a project: which template it belongs to. Routing repair leaves a marked project alone. */
const MARK = path.join('ProjectSettings', 'Packages', 'com.recroom.studio', 'LauncherTemplate.json');
const SKIP = new Set(['library', 'temp', 'logs', 'obj', '.git', 'usersettings']);

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

function setServer(text, url) {
  let section = '';
  let done = false;
  const lines = text.split(/\r?\n/).map((line) => {
    const heading = /^\[([^\]]+)\]$/.exec(line.trim());
    if (heading) section = heading[1].trim().toLowerCase();
    if (done || section !== 'network' || !/^\s*ServerUrl\s*=/i.test(line)) return line;
    done = true;
    return `ServerUrl=${url}`;
  });
  return done ? lines.join('\n') : `${lines.join('\n').trimEnd()}\n\n[Network]\nServerUrl=${url}\n`;
}

function store(root) {
  const at = (...rest) => path.join(root, ...rest);
  const list = () =>
    (fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [])
      .filter((e) => e.isDirectory() && / Template$/.test(e.name))
      .map((e) => ({ id: e.name, ...readJson(at(e.name, 'template.json')) }))
      .filter((t) => typeof t.name === 'string')
      .sort((a, b) => a.name.localeCompare(b.name));
  /** A template by the id the page sent: only ever one of `list`, never a path. */
  const find = (id) => {
    const hit = list().find((t) => t.id === id);
    if (!hit) throw new Error('That Studio template is not there any more.');
    return hit;
  };
  const filesOf = (t) => (t.files ? at(t.id, 'ProjectTemplate') : null);

  async function add({ name: rawName, source, server } = {}, extract) {
    const { name } = folderName(String(rawName ?? '').replace(/\s*template\s*$/i, ''));
    const id = `${name} Template`;
    if (fs.existsSync(at(id))) throw new Error(`You already have a Studio template called ${name}.`);
    const url = serverSettings(server).ApiHost ?? null;
    if (!url && !source) throw new Error('Give the server address, or the folder or .zip of your own template.');
    const work = at('.adding');
    fs.rmSync(work, { recursive: true, force: true });
    try {
      fs.mkdirSync(path.join(work, 'next'), { recursive: true });
      if (source) {
        let from = path.resolve(String(source));
        const info = fs.statSync(from, { throwIfNoEntry: false });
        if (!info) throw new Error('That template is not there any more.');
        if (!info.isDirectory()) {
          if (!/\.zip$/i.test(from)) throw new Error('Pick a .zip file or a folder.');
          await extract(from, path.join(work, 'zip'));
          from = path.join(work, 'zip');
        }
        from = unwrap(from);
        for (const inner of [path.join('RecRoomStudio', 'ProjectTemplate'), 'ProjectTemplate'])
          if (fs.existsSync(path.join(from, inner, 'ProjectSettings'))) from = path.join(from, inner);
        if (!['Assets', 'Packages', 'ProjectSettings'].every((d) => fs.existsSync(path.join(from, d))))
          throw new Error('That is not a Studio template. It needs Assets, Packages and ProjectSettings in it.');
        if (!url && !fs.existsSync(path.join(from, INI)))
          throw new Error(`That template has no ${INI}, so it needs a server address.`);
        fs.cpSync(from, path.join(work, 'next', 'ProjectTemplate'), {
          recursive: true,
          // what Unity rebuilds by itself, when the template is a project someone has opened
          filter: (file) => path.dirname(file) !== from || !SKIP.has(path.basename(file).toLowerCase()),
        });
      }
      fs.writeFileSync(
        path.join(work, 'next', 'template.json'),
        JSON.stringify({ name, server: url, files: !!source, addedAt: new Date().toISOString() }, null, 2),
      );
      fs.renameSync(path.join(work, 'next'), at(id));
      return { id, name };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Projects made from it keep working: they have their own copy. */
  const remove = (id) => fs.rmSync(at(find(id).id), { recursive: true, force: true });

  /** Point a project at a template's server (`null` = RecFlare's). Its files and packages stay. */
  function attach(project, id) {
    if (!path.isAbsolute(String(project ?? '')) || !fs.existsSync(path.join(project, 'ProjectSettings')))
      throw new Error('That folder is not a Studio project any more.');
    const free = () => {
      if (fs.existsSync(path.join(project, 'Temp', 'UnityLockfile'))) throw new Error('Close the project in Unity first.');
    };
    const file = path.join(project, INI);
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!id) {
      free();
      fs.writeFileSync(file, repairText(now));
      fs.rmSync(path.join(project, MARK), { force: true });
      return;
    }
    const t = find(id);
    const own = t.files && path.join(filesOf(t), INI);
    const base = own && fs.existsSync(own) ? fs.readFileSync(own, 'utf8') : repairText(now);
    const next = t.server ? setServer(base, t.server) : base;
    if (next === now && of(project)?.id === t.id) return; // already on it: an open project may stay open
    free();
    fs.writeFileSync(file, next);
    fs.mkdirSync(path.dirname(path.join(project, MARK)), { recursive: true });
    fs.writeFileSync(path.join(project, MARK), JSON.stringify({ id: t.id, name: t.name }, null, 2));
  }

  /** The template a project belongs to: its id and name, or null for RecFlare's. */
  const of = (project) => readJson(path.join(String(project), MARK));

  return { list, find, filesOf, add, remove, attach, of };
}

module.exports = { store, setServer, MARK };
