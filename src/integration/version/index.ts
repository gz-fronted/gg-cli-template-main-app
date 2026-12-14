import { buildVersion, versionUrl } from 'virtual:app-version';
import { VersionManager } from './VersionManager';

export const versionManager = new VersionManager({
  host: buildVersion,
  hostVersionUrl: versionUrl,
  enabled: import.meta.env.PROD && import.meta.env.VITE_VERSION_CHECK_ENABLED !== 'false',
  intervalMs: Number(import.meta.env.VITE_VERSION_CHECK_INTERVAL_MS),
  remindIntervalMs: Number(import.meta.env.VITE_VERSION_REMIND_INTERVAL_MS),
  timeoutMs: Number(import.meta.env.VITE_VERSION_CHECK_TIMEOUT_MS),
});
