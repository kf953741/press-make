export * from "./types.js";
export * from "./blake3.js";
export * from "./audit.js";
export * from "./cloudflare-pages.js";
export * from "./s3-r2.js";
export * from "./github-pages.js";
export * from "./byo-zip.js";
export * from "./pressmake-cloud.js";

import { ByoZipDeployAdapter } from "./byo-zip.js";
import { CloudflarePagesDeployAdapter } from "./cloudflare-pages.js";
import { GitHubPagesDeployAdapter } from "./github-pages.js";
import { S3R2DeployAdapter } from "./s3-r2.js";
import type { DeployProviderAdapter, DeployProviderId } from "./types.js";

export const DEPLOY_PROVIDER_IDS: readonly DeployProviderId[] = [
  "cloudflare-pages",
  "s3-r2",
  "github-pages",
  "byo-zip",
] as const;

export function createDeployProviderAdapters(): {
  "cloudflare-pages": CloudflarePagesDeployAdapter;
  "s3-r2": S3R2DeployAdapter;
  "github-pages": GitHubPagesDeployAdapter;
  "byo-zip": ByoZipDeployAdapter;
} {
  return {
    "cloudflare-pages": new CloudflarePagesDeployAdapter(),
    "s3-r2": new S3R2DeployAdapter(),
    "github-pages": new GitHubPagesDeployAdapter(),
    "byo-zip": new ByoZipDeployAdapter(),
  };
}

export function getDeployProviderAdapter(providerId: DeployProviderId): DeployProviderAdapter<never> {
  const adapters = createDeployProviderAdapters();
  return adapters[providerId] as unknown as DeployProviderAdapter<never>;
}
