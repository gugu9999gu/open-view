export type StudioStatus = {
  running: boolean;
  webProject?: boolean;
  url?: string;
  target?: string | null;
  error?: string;
};

declare module 'claude-code' {
  interface PluginState {
    'open-view': { status: StudioStatus | null; hidden: boolean; busy: boolean };
  }
}
