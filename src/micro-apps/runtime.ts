import Garfish from 'garfish';
import { versionManager } from '@/integration/version';
import type { SubAppVersionHandle } from '@/integration/version/VersionManager';
import { loadWithTimeout } from './loadWithTimeout';
import { recordLifecycle, RefreshRequiredError } from './diagnostics';

type GarfishApp = NonNullable<Awaited<ReturnType<typeof Garfish.loadApp>>>;

export interface MicroAppDefinition {
  name: string;
  entry: string;
  basename: string;
  versionUrl?: string;
}

interface RuntimeSlot {
  key: string;
  app: GarfishApp;
  version: SubAppVersionHandle;
  target: { host: HTMLElement | null };
  owner: symbol | null;
  failed: boolean;
}

// 稳定 ID 让框架按应用名缓存的性能 getter 在容器重建后仍可解析，不保留旧 DOM。
function createDomGetter(target: RuntimeSlot['target'], hostId: string) {
  return () => (hostId ? document.getElementById(hostId) : target.host);
}

export interface MicroAppRuntimeOptions {
  maxTotalSlots?: number;
  loadTimeoutMs?: number;
}

/** 页面关闭时完整卸载；失败残留和在途加载继续占用容量。 */
export function createMicroAppRuntime(
  getProps: (definition: MicroAppDefinition) => Record<string, unknown>,
  { maxTotalSlots = 15, loadTimeoutMs = 30_000 }: MicroAppRuntimeOptions = {},
) {
  const slots = new Set<RuntimeSlot>();
  const pendingLoads = new Map<string, Promise<GarfishApp | null>>();
  let queue: Promise<void> = Promise.resolve();
  let sessionVersion = 0;
  let disposal: Promise<void> | undefined;
  let blocked = false;

  // 只限制调用方等待时间，不放开底层队列，避免与未结束的 mount 并发。
  function observe<T>(work: Promise<T>, onTimeout: () => void, name: string): Promise<T> {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        blocked = true;
        onTimeout();
        recordLifecycle(name, 'timeout', Date.now() - started);
        reject(new RefreshRequiredError('子应用操作超时，请刷新主应用后重试'));
      }, loadTimeoutMs);
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }

  // Garfish 会合并同名 loadApp 请求，生命周期串行后不同宿主才不会抢到同一实例。
  function enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function remove(slot: RuntimeSlot): void {
    slot.failed = true;
    slot.version.dispose();
    try {
      if (slot.app.mounted && !slot.app.unmount()) {
        throw new Error('子应用卸载失败');
      }
      if (!slot.app.mounted && Garfish.activeApps?.includes(slot.app)) {
        throw new Error('子应用仍被框架持有，资源尚未释放');
      }
      slots.delete(slot);
      recordLifecycle('runtime', 'unmounted');
    } finally {
      slot.target.host = null;
      slot.owner = null;
      slot.app.appInfo.props = {};
    }
  }

  function reserveCapacity(): void {
    if (slots.size + pendingLoads.size >= maxTotalSlots) {
      throw new RefreshRequiredError('子应用运行时容量已满，请刷新主应用');
    }
  }

  function attach(definition: MicroAppDefinition, host: HTMLElement) {
    // 封锁后不再向阻塞队列追加任务，也不为拒绝的挂载保留宿主或安排清理。
    if (blocked) {
      return {
        ready: Promise.reject<void>(new RefreshRequiredError()),
        release: () => Promise.resolve(),
      };
    }
    const owner = Symbol(definition.name);
    const version = sessionVersion;
    let cancelled = false;
    let slot: RuntimeSlot | undefined;
    const isCurrent = () => !cancelled && version === sessionVersion && host.isConnected;

    recordLifecycle(definition.name, 'queued');
    const work = enqueue(async () => {
      if (blocked) throw new RefreshRequiredError();
      if (!isCurrent()) return;
      const entry = definition.entry.trim();
      if (!entry) throw new Error('未配置子应用入口地址');
      const key = JSON.stringify([definition.name, definition.basename, entry]);

      try {
        if (!slot) {
          // Garfish 会把同名在途请求合并；超时重试不能接回旧请求的晚到实例。
          if (pendingLoads.has(definition.name))
            throw new RefreshRequiredError('子应用仍在加载，请刷新主应用后重试');
          reserveCapacity();
          // 闭包只保留可清空的槽位，释放后不继续引用旧 React 宿主 DOM。
          const target = { host: host as HTMLElement | null };
          recordLifecycle(definition.name, 'resources');
          const pending = Garfish.loadApp(definition.name, {
            entry,
            basename: definition.basename,
            sandbox: false,
            cache: false,
            domGetter: createDomGetter(target, host.id),
            // 资源加载阶段不持有登录态，实际执行 mount 前再注入。
            props: {},
          });
          const tracked = pending.finally(() => {
            if (pendingLoads.get(definition.name) === tracked) pendingLoads.delete(definition.name);
          });
          pendingLoads.set(definition.name, tracked);
          let app: GarfishApp | null;
          try {
            app = await loadWithTimeout(tracked, loadTimeoutMs, (lateApp) => {
              target.host = null;
              if (lateApp) lateApp.appInfo.props = {};
            });
          } catch (error) {
            target.host = null;
            throw error;
          }
          if (!app) throw new Error('子应用加载失败');
          const handle = versionManager.createSubApp(
            definition.name,
            definition.name,
            entry,
            definition.versionUrl,
          );
          slot = { key, app, target, owner, version: handle, failed: false };
          slots.add(slot);
        }
        slot.target.host = host;
        slot.owner = owner;
        if (isCurrent()) {
          // 每次 mount 都读取当前登录态，避免复用启动时的 token 快照。
          slot.app.appInfo.props = { ...getProps(definition), hostVersion: slot.version.protocol };
          recordLifecycle(definition.name, 'mount');
          const success = await slot.app.mount();
          if (!success) throw new Error('子应用挂载失败');
        }
        if (!isCurrent()) {
          remove(slot);
        } else {
          slot.version.ready();
          recordLifecycle(definition.name, 'ready');
        }
      } catch (error) {
        if (slot) {
          try {
            remove(slot);
          } catch {
            recordLifecycle(definition.name, 'error');
            throw new RefreshRequiredError('子应用操作及清理失败，请刷新主应用后重试');
          }
        }
        recordLifecycle(definition.name, 'error');
        throw error;
      }
    });

    const ready = observe(
      work,
      () => {
        cancelled = true;
      },
      definition.name,
    );

    return {
      ready,
      release: () => {
        cancelled = true;
        const release = enqueue(() => {
          try {
            if (slot?.owner === owner) {
              remove(slot);
            }
          } finally {
            // release 句柄不再持有已卸载的槽位。
            slot = undefined;
          }
        });
        return observe(release, () => undefined, definition.name);
      },
    };
  }

  function dispose(): Promise<void> {
    // 立即使在途加载失效，清理任务排队等待加载/挂载完成后再执行。
    sessionVersion += 1;
    if (disposal) return disposal;
    const work = enqueue(() => {
      const errors: unknown[] = [];
      for (const slot of [...slots]) {
        try {
          remove(slot);
        } catch (error) {
          errors.push(error);
        }
      }
      if (pendingLoads.size) errors.push(new Error('仍有超时的底层加载未返回'));
      if (errors.length) throw new AggregateError(errors, '子应用运行时清理失败');
    });
    const tracked = observe(work, () => undefined, 'dispose').finally(() => {
      if (disposal === tracked) disposal = undefined;
    });
    disposal = tracked;
    return tracked;
  }

  return { attach, dispose };
}
