export type StudioStatus = {
  running: boolean;
  webProject?: boolean;
  url?: string;
  target?: string | null;
  proxyUrl?: string | null;
  devPid?: number;
  canStartDev?: boolean;
  error?: string;
};

declare module 'claude-code' {
  interface PluginState {
    'open-view': { status: StudioStatus | null; hidden: boolean; busy: string };
  }
}
