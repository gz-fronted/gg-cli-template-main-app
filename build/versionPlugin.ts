import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';

const moduleId = 'virtual:app-version';
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function versionPlugin(name: string): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'app-build-version',
    enforce: 'post',
    configResolved(resolved) {
      config = resolved;
    },
    resolveId(id) {
      if (id === moduleId) return '\0' + moduleId;
    },
    load(id) {
      if (id !== '\0' + moduleId) return;
      // The classic script runs before the host module and belongs to this HTML release.
      return `const script = globalThis.document?.querySelector('script[data-host-build]');
        export const buildVersion = script?.hostBuildVersion;
        export const versionUrl = script ? new URL('../version.json', script.src).href : '';`;
    },
    generateBundle: {
      order: 'post',
      async handler(_options, bundle) {
        const html = bundle['index.html'];
        if (
          html?.type !== 'asset' ||
          typeof html.source !== 'string' ||
          !html.source.includes('<head>')
        ) {
          this.error('主应用版本检测需要包含 <head> 的 index.html');
        }
        const hashes = new Map<string, string>();
        async function collectPublic(dir: string, prefix: string): Promise<void> {
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            const key = path.posix.join(prefix, entry.name);
            if (entry.isDirectory()) await collectPublic(file, key);
            else hashes.set(key, sha256(await readFile(file)));
          }
        }
        if (config.publicDir && config.build.copyPublicDir && existsSync(config.publicDir)) {
          await collectPublic(config.publicDir, '');
        }
        for (const file of Object.values(bundle)) {
          hashes.set(file.fileName, sha256(file.type === 'chunk' ? file.code : file.source));
        }
        const files = [...hashes.keys()]
          .filter(
            (file) => file !== 'version.json' && file !== 'stats.html' && !file.endsWith('.map'),
          )
          .sort();
        const buildId = sha256(JSON.stringify(files.map((file) => [file, hashes.get(file)])));
        const version = JSON.stringify({ name, buildId, buildTime: new Date().toISOString() });
        const script = `document.currentScript.hostBuildVersion = ${version};\n`;
        const fileName = `assets/host-version-${sha256(script).slice(0, 16)}.js`;
        this.emitFile({ type: 'asset', fileName, source: script });
        this.emitFile({ type: 'asset', fileName: 'version.json', source: version + '\n' });
        html.source = html.source.replace(
          '<head>',
          () => `<head>\n    <script data-host-build src="${config.base}${fileName}"></script>`,
        );
      },
    },
  };
}
