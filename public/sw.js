/* Protocol 1. App releases are selected explicitly; worker upgrades wait for old tabs to close. */
importScripts('/offline-toolkit.js');
const FILES = 'say-less-app-files-v1';
const DB = 'say-less-app-releases-v1';
const validVersion = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
let database;
function db() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('metadata');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function read(key) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const request = database.transaction('metadata').objectStore('metadata').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function write(entries) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('metadata', 'readwrite');
    for (const [key, value] of entries) tx.objectStore('metadata').put(value, key);
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || Error('Release metadata could not be saved.'));
  });
}
function validate(manifest, version) {
  if (!validVersion(version) || manifest?.schema !== 1 || manifest.version !== version || !Array.isArray(manifest.assets) || !manifest.assets.length || !manifest.routes) throw Error('Invalid release manifest.');
  const urls = new Set();
  for (const asset of manifest.assets) {
    if (typeof asset.url !== 'string' || !/^\/(assets|releases\/files)\/[\w./-]+$/.test(asset.url) || asset.url.includes('..') || urls.has(asset.url) || !validVersion(asset.sha256) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0) throw Error('Invalid release asset.');
    urls.add(asset.url);
  }
  if (!manifest.routes['/'] || Object.entries(manifest.routes).some(([route, url]) => !route.startsWith('/') || !urls.has(url))) throw Error('Invalid release routes.');
  return manifest;
}
const { obtain, complete: allVerified, stage } = globalThis.OfflineToolkit;
async function download(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(60000), redirect: 'error' });
  if (!response.ok) throw Error(`Download failed (${response.status}): ${url}`);
  return response;
}
function filePolicy(cache, asset) {
  return {
    lookup: [() => cache.match(asset.url)],
    download: () => download(asset.url),
    save: verified => cache.put(asset.url, verified),
    saveReused: false,
  };
}
async function file(asset) {
  return (await obtain(asset, filePolicy(await caches.open(FILES), asset))).response;
}
async function complete(manifest) {
  const cache = await caches.open(FILES);
  return allVerified(manifest.assets, asset => cache.match(asset.url));
}
async function status() {
  const state = await read('state') || {};
  const manifest = state.selected && await read(`release:${state.selected}`);
  return { selected: state.selected || null, pending: state.pending || null, complete: !!manifest && await complete(validate(manifest, state.selected)) };
}
async function install(version, progress) {
  if (!validVersion(version)) throw Error('Invalid release version.');
  // A cached manifest allows retrying apply after a save failure, including offline.
  const manifest = validate(await read(`release:${version}`) || await (await download(`/releases/${version}.json`)).json(), version);
  const cache = await caches.open(FILES);
  await stage(manifest.assets, asset => filePolicy(cache, asset), (index, count) =>
    progress(`Checking and saving app files · ${index + 1} / ${count}`));

  if (!await complete(manifest)) throw Error('The download is incomplete. Your current app is unchanged.');
  const state = await read('state') || {};
  // Keep all previous manifests/files: an open tab may still request an old lazy chunk.
  const catalog = await read('catalog') || [];
  await write([[`release:${version}`, manifest], ['catalog', [...new Set([...catalog, version])]], ['state', { ...state, pending: version }]]);
}
async function select(version, onlyIfUnselected) {
  // A first-install request from an older tab must not undo another tab's update.
  if (onlyIfUnselected && (await read('state'))?.selected) return;
  if (!validVersion(version)) throw Error('Invalid release version.');
  const manifest = validate(await read(`release:${version}`), version);
  if (!await complete(manifest)) throw Error('Required files are missing. Retry the update; this page will stay open.');
  await write([['state', { selected: version, pending: null }]]);
}
// Serialize installs/selections across tabs, including requests after failures.
let operations = Promise.resolve();
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (!port) return;
  const { protocol, type, version, onlyIfUnselected } = event.data || {};
  const run = async () => {
    try {
      if (protocol !== 1) throw Error('Offline updater needs all other tabs closed before retrying.');
      let result;
      if (type === 'status') result = await status();
      else if (type === 'install') result = await install(version, progress => port.postMessage({ progress }));
      else if (type === 'select') result = await select(version, onlyIfUnselected);
      else throw Error('Unknown update request.');
      port.postMessage({ result });
    } catch (error) { port.postMessage({ error: error.message || 'Offline update failed.' }); }
  };
  operations = operations.then(run, run);
  event.waitUntil(operations);
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
async function serve(request) {
  const url = new URL(request.url);
  const state = await read('state');
  const selected = state?.selected && await read(`release:${state.selected}`);
  if (selected?.routes[url.pathname]) {
    const asset = selected.assets.find(asset => asset.url === selected.routes[url.pathname]);
    return await file(asset);
  }
  // Immutable URLs work for both the selected release and older open tabs.
  const catalog = await read('catalog') || [];
  for (const version of catalog) {
    const manifest = await read(`release:${version}`);
    const asset = manifest?.assets.find(asset => asset.url === url.pathname);
    if (asset) return await file(asset);
  }
  return fetch(request);
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Optional engine/model caches retain their own policy. Never intercept version checks.
  if (url.pathname === '/latest.json' || url.pathname === '/sw.js' || /^\/(models|vendor|data)\//.test(url.pathname) || /^\/releases\/[a-f0-9]+\.json$/.test(url.pathname)) return;
  event.respondWith(serve(event.request).catch(() => new Response('This app file is unavailable. Reconnect and retry. Your saved learning data has not been removed.', { status: 503, headers: { 'Content-Type': 'text/plain' } })));
});
