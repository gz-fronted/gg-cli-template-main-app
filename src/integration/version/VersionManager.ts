export interface BuildVersion {
  name: string;
  buildId: string;
  buildTime: string;
}

/** Passed through Garfish props; registration must use the child's compiled constant. */
export interface HostVersionProtocol {
  protocolVersion: 1;
  register: (version: BuildVersion) => void;
}

export interface SubAppVersionHandle {
  protocol: HostVersionProtocol;
  ready: () => void;
  dispose: () => void;
}

interface RunningApp {
  appId: string;
  url: string;
  version?: BuildVersion;
  ready: boolean;
  remote?: BuildVersion;
}

interface VersionManagerOptions {
  host: BuildVersion | undefined;
  hostVersionUrl: string;
  enabled?: boolean;
  intervalMs?: number;
  remindIntervalMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export function isBuildVersion(value: unknown): value is BuildVersion {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BuildVersion>;
  return [candidate.name, candidate.buildId, candidate.buildTime].every(
    (field) => typeof field === 'string' && field.trim().length > 0,
  );
}

/** /app and /app/ are directories; /app/index.html is an HTML entry. */
export function resolveVersionUrl(entry: string, versionUrl?: string): string | undefined {
  try {
    // Resolve relative entries against the origin, never the current business route.
    const base = new URL(entry, window.location.origin + '/');
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) return;
    base.search = '';
    base.hash = '';
    if (!/\.html?$/i.test(base.pathname) && !base.pathname.endsWith('/')) base.pathname += '/';
    const result = new URL(versionUrl?.trim() || 'version.json', base);
    if (['http:', 'https:'].includes(result.protocol) && !result.username && !result.password)
      return result.href;
  } catch {
    // An invalid or unsupported entry must never block loading the application.
  }
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

const MAX_REMINDER_RECORDS = 512;

/** In-memory registry, request isolation and one global reminder for the whole shell. */
export class VersionManager {
  private readonly options: Required<Omit<VersionManagerOptions, 'fetch'>>;
  private readonly request: typeof fetch;
  private readonly host: RunningApp;
  private readonly apps = new Map<string, RunningApp>();
  private readonly pending = new Map<
    string,
    {
      promise: Promise<BuildVersion | undefined>;
      controller: AbortController;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly remindedAt = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private activeTabId: string | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private generation = 0;
  private notice: 'none' | 'modal' | 'banner' = 'none';

  constructor(options: VersionManagerOptions) {
    this.options = {
      ...options,
      enabled: options.enabled ?? true,
      intervalMs: positive(options.intervalMs, 5 * 60_000),
      remindIntervalMs: positive(options.remindIntervalMs, 30 * 60_000),
      timeoutMs: positive(options.timeoutMs, 8_000),
    };
    this.request = options.fetch ?? ((...args) => window.fetch(...args));
    this.host = {
      appId: '@host',
      url: options.hostVersionUrl
        ? new URL(options.hostVersionUrl, window.location.origin + '/').href
        : '',
      version: options.host,
      ready: true,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): boolean => this.notice === 'modal';
  getNotice = () => this.notice;

  start(): void {
    if (this.started || !this.options.enabled) return;
    this.started = true;
    this.timer = setInterval(() => {
      void this.check();
    }, this.options.intervalMs);
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onOnline);
    void this.check();
  }

  destroy(): void {
    this.started = false;
    this.generation += 1;
    clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onOnline);
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.controller.abort();
    }
    this.pending.clear();
    this.apps.clear();
    this.remindedAt.clear();
    this.host.remote = undefined;
    this.activeTabId = null;
    this.setNotice('none');
  }

  /** A handle belongs to one real mount attempt, including separate tabs of the same app. */
  createSubApp(
    tabId: string,
    appId: string,
    entry: string,
    versionUrl?: string,
  ): SubAppVersionHandle {
    const app: RunningApp = {
      appId,
      url: resolveVersionUrl(entry, versionUrl) ?? '',
      ready: false,
    };
    this.apps.set(tabId, app);
    const current = () => this.apps.get(tabId) === app;
    return {
      protocol: {
        protocolVersion: 1,
        register: (version) => {
          if (!current() || !isBuildVersion(version)) return;
          // The same instance cannot silently replace its running version with a remote version.
          if (app.version) return;
          app.version = { ...version };
          if (app.ready && this.activeTabId === tabId) void this.checkSubApp();
        },
      },
      ready: () => {
        if (!current()) return;
        app.ready = true;
        if (this.activeTabId === tabId) void this.checkSubApp();
      },
      dispose: () => {
        if (!current()) return;
        this.apps.delete(tabId);
        this.reconcile();
      },
    };
  }

  setActiveTab(tabId: string | null): void {
    if (tabId === this.activeTabId) return;
    this.activeTabId = tabId;
    this.reconcile();
    void this.checkSubApp();
  }

  async check(): Promise<void> {
    this.pruneReminders(Date.now());
    await Promise.all([this.checkApp(this.host), this.checkSubApp()]);
  }

  dismiss = (): void => {
    const now = Date.now();
    for (const app of this.eligibleApps()) {
      if (app.remote && app.remote.buildId !== app.version?.buildId) {
        const key = this.reminderKey(app);
        // Keep insertion order aligned with the most recent dismissal.
        this.remindedAt.delete(key);
        this.remindedAt.set(key, now);
      }
    }
    this.pruneReminders(now);
    this.reconcile();
  };

  private onVisible = (): void => {
    if (!document.hidden) void this.check();
  };
  private onOnline = (): void => {
    void this.check();
  };

  private eligibleApps(): RunningApp[] {
    const active = this.activeTabId ? this.apps.get(this.activeTabId) : undefined;
    return active?.ready && active.version ? [this.host, active] : [this.host];
  }

  private checkSubApp(): Promise<void> {
    const active = this.activeTabId ? this.apps.get(this.activeTabId) : undefined;
    return active ? this.checkApp(active) : Promise.resolve();
  }

  private async checkApp(app: RunningApp): Promise<void> {
    if (
      !this.started ||
      document.hidden ||
      !app.url ||
      !app.version ||
      !this.eligibleApps().includes(app)
    )
      return;
    const generation = this.generation;
    const remote = await this.fetchVersion(app);
    // Ignore responses from a destroyed manager, removed instance or previous active tab.
    if (
      !this.started ||
      generation !== this.generation ||
      document.hidden ||
      !this.eligibleApps().includes(app)
    )
      return;
    if (remote && remote.name === app.version.name) {
      app.remote = remote;
      this.reconcile();
    }
  }

  private fetchVersion(app: RunningApp): Promise<BuildVersion | undefined> {
    const key = JSON.stringify([app.appId, app.url]);
    const existing = this.pending.get(key);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    // No business client, Token header, cookies, interceptor or global error feedback.
    const promise = Promise.resolve()
      .then(async () => {
        const url = new URL(app.url);
        url.searchParams.set(
          '_versionCheck',
          `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        );
        const response = await this.request(url.href, {
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal,
          redirect: 'error',
        });
        if (!response.ok) return;
        const value: unknown = await response.json();
        return isBuildVersion(value) ? value : undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timeout);
        if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
      });
    this.pending.set(key, { promise, controller, timeout });
    return promise;
  }

  private reminderKey(app: RunningApp): string {
    return JSON.stringify([app.appId, app.url, app.remote?.buildId]);
  }

  private pruneReminders(now: number): void {
    // Expired records no longer suppress a notice; reuse checks instead of another timer.
    for (const [key, timestamp] of this.remindedAt) {
      if (now - timestamp >= this.options.remindIntervalMs) this.remindedAt.delete(key);
    }
    while (this.remindedAt.size > MAX_REMINDER_RECORDS) {
      const oldest = this.remindedAt.keys().next().value;
      if (oldest === undefined) break;
      this.remindedAt.delete(oldest);
    }
  }

  private reconcile(): void {
    if (!this.started) return;
    const updates = this.eligibleApps().filter(
      (app) => app.remote && app.remote.buildId !== app.version?.buildId,
    );
    if (!updates.length) {
      this.setNotice('none');
      return;
    }
    if (document.hidden) return;
    const needsReminder = updates.some((app) => {
      const last = this.remindedAt.get(this.reminderKey(app));
      return last === undefined || Date.now() - last >= this.options.remindIntervalMs;
    });
    this.setNotice(needsReminder ? 'modal' : 'banner');
  }

  private setNotice(value: VersionManager['notice']): void {
    if (this.notice === value) return;
    this.notice = value;
    for (const listener of this.listeners) listener();
  }
}
