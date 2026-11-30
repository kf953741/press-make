export interface PreviewGameServicesConfig {
  readonly httpUrl: string;
  readonly wsUrl: string;
}

/** Available only in an explicitly opted-in Press Make Desktop preview. */
export function getPreviewGameServicesConfig(): PreviewGameServicesConfig | undefined {
  return (globalThis as typeof globalThis & {
    __PRESSMAKE_GAME_SERVICES__?: PreviewGameServicesConfig;
  }).__PRESSMAKE_GAME_SERVICES__;
}
