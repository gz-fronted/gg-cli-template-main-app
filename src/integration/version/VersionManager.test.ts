import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VersionManager, resolveVersionUrl, type BuildVersion } from './VersionManager';

const host = { name: 'main', buildId: 'host-old', buildTime: '2026-11-25T00:00:00Z' };
const child = { name: 'child', buildId: 'child-old', buildTime: host.buildTime };
const newer = (version: BuildVersion, id = 'new') => ({ ...version, buildId: id });
const json = (value: unknown, status = 200) =>
  ({ ok: status === 200, json: async () => value }) as Response;
let managers: VersionManager[];
let hidden = false;

function setup(options: Partial<ConstructorParameters<typeof VersionManager>[0]> = {}) {
  const request = vi.fn<typeof fetch>().mockResolvedValue(json(host));
  const manager = new VersionManager({
    host,
    hostVersionUrl: 'https://host.test/portal/version.json',
    fetch: request,
    ...options,
  });
  managers.push(manager);
  return { manager, request };
}

async function settle() {
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

beforeEach(() => {
  managers = [];
  hidden = false;
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});
afterEach(() => {
  for (const manager of managers) manager.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('entry URL resolution', () => {
  it.each([
    ['https://child.test/app', undefined, 'https://child.test/app/version.json'],
    ['https://child.test/app/', undefined, 'https://child.test/app/version.json'],
    [
      'https://child.test/app/index.html?v=1#/route',
      undefined,
      'https://child.test/app/version.json',
    ],
    [
      'https://child.test/app/index.htm',
      '../meta/build.json',
      'https://child.test/meta/build.json',
    ],
    ['//child.test/app/', '/release.json', `${window.location.protocol}//child.test/release.json`],
    ['/app', undefined, `${window.location.origin}/app/version.json`],
    ['child/', undefined, `${window.location.origin}/child/version.json`],
    [
      'https://child.test/app',
      'https://cdn.test/version.json?v=1',
      'https://cdn.test/version.json?v=1',
    ],
    ['javascript:alert(1)', undefined, undefined],
    ['https://user:secret@child.test/', undefined, undefined],
  ])('resolves %s with %s', (entry, override, expected) => {
    expect(resolveVersionUrl(entry, override)).toBe(expected);
  });
});

it('checks host on start, emits one notice and uses isolated uncached requests', async () => {
  const { manager, request } = setup();
  request.mockResolvedValue(json(newer(host)));
  const changed = vi.fn();
  manager.subscribe(changed);
  manager.start();
  manager.start();
  await settle();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toMatch(
    /^https:\/\/host.test\/portal\/version.json\?_versionCheck=/,
  );
  expect(request.mock.calls[0][1]).toMatchObject({
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  expect(request.mock.calls[0][1]?.headers).toBeUndefined();
  expect(manager.getSnapshot()).toBe(true);
  await manager.check();
  expect(changed).toHaveBeenCalledTimes(1);
});

it('disabled manager never requests or starts timers', async () => {
  const { manager, request } = setup({ enabled: false });
  manager.start();
  await vi.advanceTimersByTimeAsync(600_000);
  window.dispatchEvent(new Event('online'));
  await manager.check();
  expect(request).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('uses one default five-minute poll and pauses it while hidden', async () => {
  const { manager, request } = setup();
  manager.start();
  manager.start();
  await settle();
  await vi.advanceTimersByTimeAsync(299_999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  hidden = true;
  await vi.advanceTimersByTimeAsync(300_000);
  expect(request).toHaveBeenCalledTimes(2);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(request).toHaveBeenCalledTimes(3);
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(request).toHaveBeenCalledTimes(4);
  manager.destroy();
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not infer child runtime from the remote file or check inactive/unready children', async () => {
  const { manager, request } = setup();
  const a = manager.createSubApp('a', 'child', 'https://child.test/app/');
  const b = manager.createSubApp('b', 'child', 'https://child.test/app/');
  b.protocol.register(child);
  b.ready();
  manager.setActiveTab('a');
  manager.start();
  await manager.check();
  expect(request.mock.calls.every(([url]) => String(url).includes('host.test'))).toBe(true);
  a.ready();
  await settle();
  expect(request.mock.calls.every(([url]) => String(url).includes('host.test'))).toBe(true);
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  a.protocol.register(child);
  await settle();
  expect(manager.getSnapshot()).toBe(true);
  expect(request.mock.calls.filter(([url]) => String(url).includes('child.test'))).toHaveLength(1);
  manager.setActiveTab(null);
  expect(manager.getSnapshot()).toBe(false);
});

it('checks a cached instance on reactivation and always retains the host', async () => {
  const { manager, request } = setup();
  const a = manager.createSubApp(
    'a',
    'child',
    'https://child.test/entry/index.html',
    '/custom.json',
  );
  a.protocol.register(child);
  a.ready();
  manager.start();
  await settle();
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  manager.setActiveTab('a');
  await settle();
  expect(manager.getSnapshot()).toBe(true);
  expect(
    request.mock.calls.some(([url]) => String(url).startsWith('https://child.test/custom.json?')),
  ).toBe(true);
  manager.dismiss();
  expect(manager.getNotice()).toBe('banner');
  manager.setActiveTab(null);
  expect(manager.getNotice()).toBe('none');
  manager.setActiveTab('a');
  expect(manager.getNotice()).toBe('banner');
  await settle();
  expect(request.mock.calls.filter(([url]) => String(url).includes('child.test'))).toHaveLength(2);
  expect(manager.getSnapshot()).toBe(false);
  request.mockResolvedValue(json(newer(host)));
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
});

it('deduplicates simultaneous requests, and discards results after switching away', async () => {
  const { manager, request } = setup();
  let finish!: (value: Response) => void;
  request.mockImplementation((url) =>
    String(url).includes('child.test')
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(json(host)),
  );
  const a = manager.createSubApp('a', 'child', 'https://child.test/');
  a.protocol.register(child);
  a.ready();
  manager.setActiveTab('a');
  manager.start();
  const check = manager.check();
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(request.mock.calls.filter(([url]) => String(url).includes('child.test'))).toHaveLength(1);
  manager.setActiveTab('b');
  finish(json(newer(child)));
  await check;
  expect(manager.getSnapshot()).toBe(false);
});

it('isolates two live tabs of the same child with different actual builds', async () => {
  const { manager, request } = setup();
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  const old = manager.createSubApp('old', 'child', 'https://child.test/');
  const fresh = manager.createSubApp('fresh', 'child', 'https://child.test/');
  old.protocol.register(child);
  old.ready();
  fresh.protocol.register(newer(child));
  fresh.ready();
  manager.setActiveTab('fresh');
  manager.start();
  await settle();
  expect(manager.getSnapshot()).toBe(false);
  manager.setActiveTab('old');
  await settle();
  expect(manager.getSnapshot()).toBe(true);
  manager.setActiveTab('fresh');
  await settle();
  expect(manager.getSnapshot()).toBe(false);
});

it('suppresses the dismissed version across tabs until configured reminder interval; new builds may remind', async () => {
  const { manager, request } = setup({ intervalMs: 100, remindIntervalMs: 1000 });
  request.mockResolvedValue(json(newer(host)));
  manager.start();
  await settle();
  manager.dismiss();
  expect(manager.getNotice()).toBe('banner');
  await vi.advanceTimersByTimeAsync(999);
  expect(manager.getSnapshot()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(manager.getSnapshot()).toBe(true);
  manager.dismiss();
  request.mockResolvedValue(json(newer(host, 'newer')));
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
});

it('clears the deferred banner when the published build matches again', async () => {
  const { manager, request } = setup();
  request.mockResolvedValue(json(newer(host)));
  manager.start();
  await settle();
  manager.dismiss();
  expect(manager.getNotice()).toBe('banner');
  request.mockResolvedValue(json(host));
  await manager.check();
  expect(manager.getNotice()).toBe('none');
});

it('aggregates simultaneous host/child updates into one modal, later dismisses both', async () => {
  const { manager, request } = setup();
  request.mockImplementation(async (url) =>
    json(newer(String(url).includes('child.test') ? child : host)),
  );
  const a = manager.createSubApp('a', 'child', 'https://child.test/');
  a.protocol.register(child);
  a.ready();
  manager.setActiveTab('a');
  const changed = vi.fn();
  manager.subscribe(changed);
  manager.start();
  await settle();
  expect(changed).toHaveBeenCalledTimes(1);
  manager.dismiss();
  await manager.check();
  expect(manager.getSnapshot()).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
});

it.each([404, 500, 'bad-json', 'network', 'invalid', 'wrong-name'])(
  'silently skips %s responses',
  async (kind) => {
    const { manager, request } = setup();
    if (typeof kind === 'number') request.mockResolvedValue(json({}, kind));
    else if (kind === 'bad-json')
      request.mockResolvedValue({
        ok: true,
        json: async () => {
          throw Error('bad JSON');
        },
      } as unknown as Response);
    else if (kind === 'network') request.mockRejectedValue(Error('network'));
    else if (kind === 'invalid') request.mockResolvedValue(json({ buildId: 'new' }));
    else request.mockResolvedValue(json({ ...newer(host), name: 'another-app' }));
    manager.start();
    await manager.check();
    expect(manager.getSnapshot()).toBe(false);
  },
);

it('aborts timed-out requests and can retry afterwards', async () => {
  const { manager, request } = setup({ timeoutMs: 50 });
  request.mockImplementationOnce(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(Error('aborted')));
      }),
  );
  manager.start();
  await settle();
  await vi.advanceTimersByTimeAsync(50);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(manager.getSnapshot()).toBe(false);
  request.mockResolvedValue(json(newer(host)));
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
});

it('invalidates disposed and replaced handles, refuses re-registration of an instance', async () => {
  const { manager, request } = setup();
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  const old = manager.createSubApp('a', 'child', 'https://child.test/');
  old.protocol.register(child);
  old.ready();
  const current = manager.createSubApp('a', 'child', 'https://child.test/');
  old.dispose();
  old.protocol.register(child);
  old.ready();
  current.protocol.register(newer(child));
  current.protocol.register(child);
  current.ready();
  manager.setActiveTab('a');
  manager.start();
  await settle();
  expect(manager.getSnapshot()).toBe(false);
  current.dispose();
  current.protocol.register(child);
  current.ready();
  await manager.check();
  expect(request.mock.calls.filter(([url]) => String(url).includes('child.test'))).toHaveLength(1);
});

it('aborts and ignores late responses on destroy, including after restart', async () => {
  const { manager, request } = setup();
  let finish!: (value: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  manager.start();
  await settle();
  manager.destroy();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  manager.start();
  await settle();
  finish(json(newer(host)));
  await settle();
  expect(manager.getSnapshot()).toBe(false);
});

it('bounds reminder history across 1000 releases while retaining recent-version suppression', async () => {
  const { manager, request } = setup();
  manager.start();
  await settle();
  for (let i = 0; i < 1000; i++) {
    request.mockResolvedValue(json(newer(host, `release-${i}`)));
    await manager.check();
    expect(manager.getSnapshot()).toBe(true);
    manager.dismiss();
  }
  expect(manager).toHaveProperty('remindedAt.size', 512);
  await manager.check();
  expect(manager.getSnapshot()).toBe(false);
  request.mockResolvedValue(json(newer(host, 'next-release')));
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
  manager.destroy();
  expect(manager).toHaveProperty('remindedAt.size', 0);
  expect(vi.getTimerCount()).toBe(0);
});

it('expires reminders even when the next version request fails', async () => {
  const { manager, request } = setup({ remindIntervalMs: 1000 });
  request.mockResolvedValue(json(newer(host)));
  manager.start();
  await manager.check();
  manager.dismiss();
  expect(manager).toHaveProperty('remindedAt.size', 1);
  vi.setSystemTime(Date.now() + 1000);
  request.mockRejectedValue(Error('offline'));
  await manager.check();
  expect(manager).toHaveProperty('remindedAt.size', 0);
  expect(manager.getSnapshot()).toBe(false);
  request.mockResolvedValue(json(newer(host)));
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
});

it('reuses unexpired reminders when a child is disposed and reopened', async () => {
  const { manager, request } = setup({ remindIntervalMs: 1000 });
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  manager.start();
  await settle();
  for (const tabId of ['first', 'reopened']) {
    const handle = manager.createSubApp(tabId, 'child', 'https://child.test/');
    handle.protocol.register(child);
    handle.ready();
    manager.setActiveTab(tabId);
    await manager.check();
    expect(manager.getSnapshot()).toBe(tabId === 'first');
    if (tabId === 'first') {
      manager.dismiss();
      handle.dispose();
    }
  }
  vi.setSystemTime(Date.now() + 1000);
  await manager.check();
  expect(manager.getSnapshot()).toBe(true);
});

it('releases 100 disposed child instances and expires their reminders using the existing timer', async () => {
  const { manager, request } = setup({ intervalMs: 50, remindIntervalMs: 1000 });
  request.mockImplementation(async (url) =>
    json(String(url).includes('child.test') ? newer(child) : host),
  );
  manager.start();
  await settle();
  for (let i = 0; i < 100; i++) {
    const tabId = `tab-${i}`;
    const handle = manager.createSubApp(tabId, `child-${i}`, `https://child.test/app-${i}/`);
    handle.protocol.register(child);
    handle.ready();
    manager.setActiveTab(tabId);
    await manager.check();
    expect(manager.getSnapshot()).toBe(true);
    manager.dismiss();
    handle.dispose();
  }
  expect(manager).toHaveProperty('apps.size', 0);
  expect(manager).toHaveProperty('pending.size', 0);
  expect(manager).toHaveProperty('remindedAt.size', 100);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(manager).toHaveProperty('remindedAt.size', 0);
  expect(vi.getTimerCount()).toBe(1);
});
