'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function readSetting(section, key) {
  const config = process.env.RECROOM_STUDIO_PATCH_CONFIG || path.join(process.env.LOCALAPPDATA, 'RecRoomStudioPatch', 'services.ini');
  if (!fs.existsSync(config)) return undefined;
  let current = ''; let value;
  for (const raw of fs.readFileSync(config, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[;#]/.test(line)) continue;
    if (line.startsWith('[') && line.endsWith(']')) { current = line.slice(1, -1).trim().toLowerCase(); continue; }
    const equals = line.indexOf('=');
    if (equals > 0 && current === section.toLowerCase() && line.slice(0, equals).trim().toLowerCase() === key.toLowerCase()) value = line.slice(equals + 1).trim();
  }
  return value;
}

function manifest() {
  return JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'studio-patch-manifest.json'), 'utf8'));
}

function resourceUrl(resource, originalOrigin, setting) {
  const match = /^1\/apps\/([^/]+)(?:\/.*)?$/.exec(resource);
  const origin = readSetting('Network', setting) || (['PatchKitApiUrl','PatchKitCacheUrl'].includes(setting) ? 'https://studio.recflare.net' : undefined);
  if (!match || !origin) return originalOrigin + '/' + resource;
  if (crypto.createHash('sha256').update(match[1]).digest('hex') !== manifest().installedAppSecretSha256) return originalOrigin + '/' + resource;
  const url = new URL(origin);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Studio distribution service must be an HTTP(S) origin.');
  return url.origin + '/' + resource;
}

function installedResource(resource) {
  if (readSetting('Launcher', 'UseInstalledTemplate') !== '1') return undefined;
  const match = /^1\/apps\/([^/]+)(?:\/(.*))?$/.exec(resource);
  if (!match) return undefined;
  const info = manifest();
  if (crypto.createHash('sha256').update(match[1]).digest('hex') !== info.installedAppSecretSha256) return undefined;
  const root = path.join(process.env.STUDIO_LAUNCHER_PORTABLE_ROOT || path.resolve(process.resourcesPath, '..'), 'Apps', 'Rec Room Studio');
  const metadata = JSON.parse(fs.readFileSync(path.join(root, 'app_data.json'), 'utf8'));
  // Any hosted release at or after the patched base template: a newer one is checked against its
  // distribution summary when a project is created (validateTemplate), not pinned here.
  if (!metadata.is_installed || !Number.isSafeInteger(metadata.installed_version_id) || metadata.installed_version_id < info.templateVersion) throw new Error('Studio installed-template version does not match this patch.');
  const version = metadata.installed_version_id;
  const suffix = match[2] || '';
  if (suffix === 'versions/latest/id') return JSON.stringify({ id: version });
  if (suffix === 'versions/' + version) return JSON.stringify({ label: 'Installed template ' + version, changelog: 'Use the locally installed, patched Studio template. Remote updates are disabled in installed-template mode.' });
  if (suffix === 'changelog') return JSON.stringify({ versions: [{ vid: version, label: 'Installed template ' + version }] });
  if (suffix === '') return JSON.stringify({ display_name: 'RecFlare Studio', patcher_whitelabel: false });
  return undefined;
}

function templateFile(source, relative) {
  const file = path.resolve(source, relative);
  if (!file.startsWith(path.resolve(source) + path.sep)) throw new Error('Invalid template manifest path');
  return file;
}

function changed(relative) {
  return new Error('RecFlare Studio package changed after patching: ' + relative + '. Install or repair the matching Studio template before creating a project.');
}

// xxHash32: the file hash PatchKit content summaries carry (seed 42, eight lowercase hex digits).
function xxhash32(data, seed) {
  const P1 = 2654435761, P2 = 2246822519, P3 = 3266489917, P4 = 668265263, P5 = 374761393;
  const rotl = (x, r) => (x << r) | (x >>> (32 - r));
  const round = (acc, lane) => Math.imul(rotl((acc + Math.imul(lane, P2)) | 0, 13), P1);
  const u32 = i => data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
  const len = data.length; let i = 0; let h;
  if (len >= 16) {
    let v1 = (seed + P1 + P2) | 0, v2 = (seed + P2) | 0, v3 = seed | 0, v4 = (seed - P1) | 0;
    for (; i + 16 <= len; i += 16) { v1 = round(v1, u32(i)); v2 = round(v2, u32(i + 4)); v3 = round(v3, u32(i + 8)); v4 = round(v4, u32(i + 12)); }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) | 0;
  } else h = (seed + P5) | 0;
  h = (h + len) | 0;
  for (; i + 4 <= len; i += 4) h = Math.imul(rotl((h + Math.imul(u32(i), P3)) | 0, 17), P4);
  for (; i < len; i++) h = Math.imul(rotl((h + Math.imul(data[i], P5)) | 0, 11), P1);
  h ^= h >>> 15; h = Math.imul(h, P2); h ^= h >>> 13; h = Math.imul(h, P3); h ^= h >>> 16;
  return (h >>> 0).toString(16).padStart(8, '0');
}

// A hosted release newer than this launcher's pinned list: the guarded files are checked against
// the release's own content summary from the Studio distribution (the same catalog the template
// was downloaded from), so a new template does not need a launcher release first.
async function validateHostedTemplate(source, version, fetchAppSecret, info) {
  const unchecked = error => new Error('Could not check RecFlare Studio template ' + version + ' against the Studio distribution (' + (error && error.message || error) + '). Check your connection and try again.');
  let appSecret;
  try {
    appSecret = await fetchAppSecret();
  } catch (error) {
    throw unchecked(error);
  }
  if (!appSecret || crypto.createHash('sha256').update(String(appSecret)).digest('hex') !== info.installedAppSecretSha256)
    throw new Error('RecFlare Studio template ' + version + ' is not from the RecFlare distribution. Install or repair the Studio template before creating a project.');
  const url = resourceUrl('1/apps/' + appSecret + '/versions/' + version + '/content_summary', 'https://api2.patchkit.net', 'PatchKitApiUrl');
  let summary;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    summary = await response.json();
  } catch (error) {
    throw unchecked(error);
  }
  const hashes = new Map((Array.isArray(summary && summary.files) ? summary.files : [])
    .filter(f => f && typeof f.path === 'string' && typeof f.hash === 'string')
    .map(f => [f.path.replace(/\\/g, '/').toLowerCase(), f.hash.toLowerCase()]));
  for (const target of info.templateFiles) {
    const expected = hashes.get(('RecRoomStudio/ProjectTemplate/' + target.path).toLowerCase());
    if (!expected) throw changed(target.path);
    if (xxhash32(fs.readFileSync(templateFile(source, target.path)), 42) !== expected) throw changed(target.path);
  }
}

// Synchronous for the pinned releases; a Promise only for a hosted release newer than them.
// `fetchAppSecret` gives the app branch's secret (not the catalog's app id, which is a different value).
function validateTemplate(source, version, fetchAppSecret) {
  const info=manifest();
  const release=info.templateReleases?.find(r=>r.version===version);
  const newest=Math.max(info.distributionVersion || 0, ...(info.templateReleases || []).map(r => r.version));
  if (!release && Number.isSafeInteger(version) && version > newest) return validateHostedTemplate(source, version, fetchAppSecret, info);
  const files=release ? release.files : info.templateFiles;
  for (const target of files) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(templateFile(source, target.path))).digest('hex');
    if (hash !== target.sha256) throw changed(target.path);
  }
}

module.exports = { readSetting, resourceUrl, installedResource, validateTemplate, xxhash32 };
