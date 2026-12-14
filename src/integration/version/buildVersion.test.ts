// @vitest-environment node
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { versionPlugin } from '../../../build/versionPlugin';

it('keeps identical releases stable, detects CSS and public changes, and loads the matching JS and URL', async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'host-version-build-'));
  try {
    await mkdir(path.join(root, 'public'));
    await writeFile(
      path.join(root, 'index.html'),
      '<html><head></head><body><script type="module" src="./main.js"></script></body></html>',
    );
    await writeFile(
      path.join(root, 'main.js'),
      `import './style.css'; import { buildVersion, versionUrl } from 'virtual:app-version'; globalThis.result = { buildVersion, versionUrl };`,
    );
    await writeFile(path.join(root, 'style.css'), 'body{color:red}');
    const buildId = async (base: string) => {
      const built = await build({
        configFile: false,
        root,
        base,
        logLevel: 'silent',
        plugins: [versionPlugin('test-host')],
        build: { write: false, minify: true, modulePreload: false },
      });
      if (Array.isArray(built) || !('output' in built)) throw Error('Expected a single output');
      const asset = (name: string) => {
        const item = built.output.find((file) => file.fileName === name);
        if (item?.type !== 'asset') throw Error('Missing ' + name);
        return String(item.source);
      };
      const html = asset('index.html');
      const src = /<script data-host-build src="([^"]+)"><\/script>/.exec(html)?.[1];
      const entry = built.output.find((file) => file.type === 'chunk' && file.isEntry);
      if (!src || entry?.type !== 'chunk') throw Error('Missing entry');
      const deploy =
        base === './' ? 'https://host.test/relative/' : new URL(base, 'https://host.test/').href;
      const script = { src: new URL(src, deploy).href };
      const context = {
        document: { currentScript: script, querySelector: () => script },
        URL,
        result: undefined,
      };
      runInNewContext(asset('assets/' + src.split('/').at(-1)), context);
      runInNewContext(entry.code, context);
      const version = JSON.parse(asset('version.json'));
      expect(version.name).toBe('test-host');
      expect(version.buildId).toMatch(/^[0-9a-f]{64}$/);
      expect(new Date(version.buildTime).toISOString()).toBe(version.buildTime);
      expect(context.result).toEqual({
        buildVersion: version,
        versionUrl: new URL('version.json', deploy).href,
      });
      return version.buildId;
    };
    const first = await buildId('/');
    expect(await buildId('/')).toBe(first);
    await writeFile(path.join(root, 'style.css'), 'body{color:blue}');
    const css = await buildId('/');
    expect(css).not.toBe(first);
    await writeFile(path.join(root, 'public', 'settings.json'), '{"enabled":true}');
    expect(await buildId('/')).not.toBe(css);
    for (const base of ['/portal/', './', 'https://cdn.test/portal/']) await buildId(base);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
