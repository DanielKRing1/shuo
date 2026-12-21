import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { prepareModelParts, writeModelParts } from './model-parts.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
}
/** Build adapter: stable input ID, immutable files, SHA-256 manifest; no server state. */
export function releaseBuild() {
  const offlineToolkit = readFileSync(createRequire(import.meta.url).resolve('@danielkring1/offline-toolkit'), 'utf8');
  const modelResources = prepareModelParts();
  let outDir = 'dist';
  const staticFiles = walk('public').filter(path => !/^public\/(models|vendor|data)\//.test(path) && path !== 'public/sw.js' && path !== 'public/speech-worker.js');
  const sources = [...walk('src'), ...walk('scripts').filter(path => path.endsWith('.mjs')), ...staticFiles,
    'index.html', 'vite.config.ts', 'package.json', 'package-lock.json', 'model-assets.json', 'public/sw.js', 'public/speech-worker.js',
    'public/vendor/sherpa/sherpa-onnx-tts.js', 'public/vendor/sherpa/sherpa-onnx-wasm-main-tts.js'];
  const input = createHash('sha256');
  for (const path of [...new Set(sources)].sort()) {
    if (!existsSync(path)) throw Error(`Missing release input: ${path}. Run npm run setup:models first.`);
    input.update(path + '\0').update(readFileSync(path)).update('\0');
  }
  const version = input.digest('hex');
  const files = [];
  const routes = {};
  function immutable(bytes, extension) {
    const fileName = `releases/files/${hash(bytes)}${extension}`;
    if (!files.some(file => file.fileName === fileName)) files.push({ type: 'asset', fileName, source: bytes });
    return '/' + fileName;
  }
  for (const path of staticFiles) routes[path.slice('public'.length)] = immutable(readFileSync(path), extname(path));
  let speech = readFileSync('public/speech-worker.js', 'utf8');
  speech = `globalThis.SPLIT_MODEL_RESOURCES = ${JSON.stringify(modelResources)};\n` + speech;
  speech = speech.replace("importScripts('/model-resource-store.js')", `importScripts('${routes['/model-resource-store.js']}')`);
  for (const name of ['sherpa-onnx-tts.js', 'sherpa-onnx-wasm-main-tts.js']) {
    const url = immutable(readFileSync(`public/vendor/sherpa/${name}`), '.js');
    speech = speech.replace(`importScripts(base+'${name}')`, `importScripts('${url}')`);
  }
  const speechUrl = immutable(Buffer.from(speech), '.js');
  return {
    version, speechUrl, modelResources,
    plugin: {
      name: 'verified-app-release', apply: 'build', enforce: 'post',
      configResolved(config) { outDir = config.build.outDir; },
      writeBundle() {
        const workerPath = join(outDir, 'sw.js');
        const worker = readFileSync(workerPath, 'utf8')
          .replace("importScripts('/offline-toolkit.js');", offlineToolkit);
        writeFileSync(workerPath, worker);
        writeModelParts(outDir, modelResources);
      },
      transformIndexHtml(html) { return html.replace('/favicon.svg', routes['/favicon.svg']); },
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          for (const file of files) this.emitFile(file);
          const html = bundle['index.html'];
          if (!html || html.type !== 'asset') throw Error('Release HTML missing.');
          const htmlBytes = Buffer.from(html.source);
          const htmlName = `releases/files/${hash(htmlBytes)}.html`;
          this.emitFile({type:'asset',fileName:htmlName,source:htmlBytes});
          routes['/'] = routes['/index.html'] = '/' + htmlName;
          const assets = [...Object.values(bundle).filter(item => item.fileName !== 'index.html'), ...files, {fileName:htmlName,source:htmlBytes}]
            .map(item => {
              const bytes = Buffer.from(item.type === 'chunk' ? item.code : item.source);
              return {url:'/'+item.fileName,bytes:bytes.length,sha256:hash(bytes)};
            }).sort((a,b) => a.url.localeCompare(b.url));
          this.emitFile({type:'asset',fileName:`releases/${version}.json`,source:JSON.stringify({schema:1,version,assets,routes},null,2)});
          this.emitFile({type:'asset',fileName:'latest.json',source:JSON.stringify({schema:1,version})});
        },
      },
    },
  };
}
