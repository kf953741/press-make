/**
 * PressMake Cloud Phase 1 — Cloudflare Worker Entrypoint (`fetch` + `scheduled`).
 *
 * Performs strict 3-way host classification via `classifyCloudRequestHost(Host)`:
 *   1. Portal / API (`play.bigsmart.cc`) -> `/api/v1/*` JSON API + Portal HTML/CDN
 *   2. Game Sandbox (`g-{releaseId}.bigsmart.cc`) -> read-only R2 asset proxy with strict CSP
 *   3. Unknown host -> 404 fail-closed (never leaks APIs, cookies, or game assets)
 */

import { classifyCloudRequestHost } from "@pressmake/cloud-contract";
import type { ExecutionContext, ExportedHandler, ScheduledEvent } from "./cf-types.js";
import {
  resolveCloudConfig,
  resolveDefaultRuntimeDeps,
  type CloudRuntimeDeps,
  type CloudWorkerEnv,
} from "./env.js";
import { jsonFail } from "./http-utils.js";
import { handleApiRequest } from "./routes/api-router.js";
import { handlePortalRequest } from "./routes/portal-router.js";
import { handleSandboxRequest } from "./routes/sandbox-router.js";
import { runScheduledCleanup } from "./services/publish-service.js";
import { CloudD1Repo } from "./storage/d1-repo.js";
import { CloudR2Store } from "./storage/r2-store.js";

export type {
  CfCache,
  CfCacheStorage,
  D1Database,
  D1PreparedStatement,
  D1Result,
  ExecutionContext,
  ExportedHandler,
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2PutOptions,
  ScheduledEvent,
} from "./cf-types.js";
export type {
  CloudEmailSendInput,
  CloudGitHubProfile,
  CloudRuntimeDeps,
  CloudTurnstileVerifyInput,
  CloudTurnstileVerifyResult,
  CloudWorkerEnv,
  ResolvedCloudConfig,
  ResolvedCloudQuotas,
} from "./env.js";
export { computePkceS256Challenge } from "./auth/pkce.js";

export function createCloudWorker(
  depsOverrides?: Partial<CloudRuntimeDeps>,
): ExportedHandler<CloudWorkerEnv> {
  return {
    async fetch(
      request: Request,
      env: CloudWorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      const isApiPath = url.pathname.startsWith("/api/v1/");

      try {
        const config = resolveCloudConfig(env);
        const deps = resolveDefaultRuntimeDeps(depsOverrides);
        const routeClass = classifyCloudRequestHost(url.host, config.origins);
        const hostHeader = request.headers.get("host")?.toLowerCase();
        const defaultPort = url.protocol === "https:" ? "443" : "80";
        const expectedProtocol = routeClass.kind === "sandbox"
          ? config.origins.sandboxProtocol
          : config.origins.portalProtocol;

        if (
          routeClass.kind === "unknown" || url.protocol !== expectedProtocol ||
          (hostHeader !== undefined && hostHeader !== url.host &&
            (url.port !== "" || hostHeader !== `${url.host}:${defaultPort}`))
        ) {
          return new Response("Unknown Host", {
            status: 404,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "x-content-type-options": "nosniff",
              "cache-control": "no-store",
            },
          });
        }

        const repo = new CloudD1Repo(env.DB);
        const r2 = new CloudR2Store(env.GAMES_BUCKET);

        if (routeClass.kind === "sandbox") {
          return await handleSandboxRequest({
            request,
            url,
            releaseId: routeClass.releaseId,
            config,
            deps,
            repo,
            r2,
          });
        }

        if (isApiPath) {
          return await handleApiRequest({
            request,
            url,
            env,
            config,
            deps,
            repo,
            r2,
          });
        }

        return await handlePortalRequest({
          request,
          url,
          env,
          config,
          deps,
          repo,
          r2,
        });
      } catch {
        if (isApiPath) {
          return jsonFail("INTERNAL_ERROR", "Internal server error");
        }
        return new Response("Internal Server Error", {
          status: 500,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      }
    },

    async scheduled(
      _event: ScheduledEvent,
      env: CloudWorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<void> {
      const deps = resolveDefaultRuntimeDeps(depsOverrides);
      const repo = new CloudD1Repo(env.DB);
      const r2 = new CloudR2Store(env.GAMES_BUCKET);
      await runScheduledCleanup({ repo, r2, now: deps.now() });
    },
  };
}

const defaultWorker: ExportedHandler<CloudWorkerEnv> = createCloudWorker();

export default defaultWorker;
