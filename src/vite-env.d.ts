/// <reference types="vitest" />
/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_VERSION_CHECK_ENABLED?: string;
  readonly VITE_VERSION_CHECK_INTERVAL_MS?: string;
  readonly VITE_VERSION_REMIND_INTERVAL_MS?: string;
  readonly VITE_VERSION_CHECK_TIMEOUT_MS?: string;
  readonly VITE_ENV: string;
  readonly VITE_API_BASE_URL: string;
  readonly VITE_APP_TITLE: string;
  readonly VITE_MICRO_APP_REACT_ENTRY: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module 'virtual:app-version' {
  export const buildVersion: { name: string; buildId: string; buildTime: string } | undefined;
  export const versionUrl: string;
}
