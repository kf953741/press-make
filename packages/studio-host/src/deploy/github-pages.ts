import { readFile } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import {
  assertStrictHttpsUrl,
  auditPublishDirectory,
  buildReleaseMarker,
  redactSecrets,
  verifyUploadedDeployment,
} from "./audit.js";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  type DeployProviderAdapter,
  type DeployReceipt,
  type DeployTargetInput,
} from "./types.js";

export const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 30_000;

const OWNER_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const REPO_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const BRANCH_RE = /^[a-zA-Z0-9._/-]{1,128}$/;
const RESERVED_SOURCE_BRANCHES = new Set(["main", "master", "develop", "head"]);
const CNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export interface GitHubPagesDeployConfig {
  owner: string;
  repo: string;
  token: string;
  /** Target GitHub Pages branch (defaults to `gh-pages`). */
  branch?: string;
  /** Optional custom domain written to root `CNAME` file (hostname only, e.g. `play.example.com`). */
  cname?: string;
  /** Optional commit message. */
  commitMessage?: string;
  /** Optional strict HTTPS GitHub API base URL (defaults to `https://api.github.com`). */
  apiBaseUrl?: string;
  /** Optional strict HTTPS live URL override. */
  liveUrl?: string;
  /** Include root `.nojekyll` file (default `true`). */
  includeNoJekyll?: boolean;
  verifyMaxAttempts?: number;
  verifyRetryDelayMs?: number;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function githubJson<T>(
  fetchFn: typeof fetch,
  url: string,
  token: string,
  init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
  allow404: boolean,
  signal?: AbortSignal,
): Promise<{ status: number; data: T | null }> {
  const res = await fetchFn(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "PressMake-Deploy/1.0",
      ...(init.headers ?? {}),
    },
    redirect: "manual",
    signal: combineSignal(signal, DEFAULT_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      redactSecrets(`GitHub API rejected redirect (${res.status}) for ${url}`, [token]),
    );
  }
  if (allow404 && res.status === 404) {
    return { status: 404, data: null };
  }
  const rawText = await res.text();
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new Error(
      redactSecrets(
        `GitHub API returned non-JSON HTTP ${res.status}: ${rawText.slice(0, 240)}`,
        [token],
      ),
    );
  }
  if (!res.ok) {
    const message =
      typeof parsed === "object" && parsed !== null && "message" in parsed
        ? String((parsed as { message?: unknown }).message)
        : rawText.slice(0, 240);
    throw new Error(
      redactSecrets(`GitHub API error (HTTP ${res.status}): ${message}`, [token]),
    );
  }
  return { status: res.status, data: parsed as T };
}

async function verifyPublishBranch(
  readGit: <T>(route: string) => Promise<{ data: T | null }>,
  parentSha: string,
): Promise<void> {
  const commit = await readGit<{ tree?: { sha?: string } }>(`commits/${encodeURIComponent(parentSha)}`);
  const treeSha = commit.data?.tree?.sha;
  if (!treeSha) throw new Error("Could not read the current GitHub Pages branch tree");
  const { data } = await readGit<{
    truncated?: boolean;
    tree?: Array<{ path?: string; mode?: string; type?: string; sha?: string }>;
  }>(`trees/${encodeURIComponent(treeSha)}`);
  if (!Array.isArray(data?.tree) || data.truncated) {
    throw new Error("Could not verify ownership of the current GitHub Pages branch");
  }
  if (data.tree.length === 0) return;
  const marker = data.tree.find((item) => item.path === PUBLISH_RELEASE_MARKER_PATH);
  if (marker?.type === "blob" && marker.mode === "100644" && marker.sha) {
    const blob = await readGit<{ encoding?: string; content?: string }>(`blobs/${encodeURIComponent(marker.sha)}`);
    if (blob.data?.encoding === "base64" && typeof blob.data.content === "string" && blob.data.content.length <= 16384) {
      try {
        const previous = JSON.parse(Buffer.from(blob.data.content, "base64").toString("utf8"));
        if (previous?.schemaVersion === 1 && previous.provider === "github-pages" &&
            typeof previous.releaseId === "string" && /^[a-f0-9]{64}$/.test(previous.artifactDigestHex) &&
            /^[a-f0-9]{64}$/.test(previous.contentFingerprint)) {
          return;
        }
      } catch {
        // Treat a malformed marker as unrelated contents.
      }
    }
  }
  throw new Error("The GitHub Pages branch has existing files without a valid Press Make release marker");
}

export class GitHubPagesDeployAdapter implements DeployProviderAdapter<GitHubPagesDeployConfig> {
  readonly id = "github-pages" as const;
  readonly label = "GitHub Pages (Git Data API)";

  validateConfig(config: GitHubPagesDeployConfig): void {
    if (!OWNER_RE.test(config.owner)) {
      throw new Error("GitHub Pages owner must be a valid GitHub username or organization");
    }
    if (!REPO_RE.test(config.repo) || config.repo === "." || config.repo === "..") {
      throw new Error("GitHub Pages repo contains invalid characters");
    }
    if (!config.token || !config.token.trim() || /[\r\n]/.test(config.token)) {
      throw new Error("GitHub Pages token is required and must not contain newlines");
    }
    if (config.branch !== undefined) {
      if (!BRANCH_RE.test(config.branch) || config.branch.includes("..") ||
          config.branch.split("/").some((segment) => !segment || segment.startsWith(".") || /\.lock$/i.test(segment))) {
        throw new Error("GitHub Pages branch contains invalid characters");
      }
      if (RESERVED_SOURCE_BRANCHES.has(config.branch.toLowerCase())) {
        throw new Error("Choose a dedicated GitHub Pages publish branch such as gh-pages");
      }
    }
    if (config.cname !== undefined) {
      if (!CNAME_RE.test(config.cname.trim())) {
        throw new Error("GitHub Pages cname must be a valid domain hostname (no protocol or path)");
      }
    }
    if (config.apiBaseUrl !== undefined) {
      assertStrictHttpsUrl(config.apiBaseUrl, "GitHub apiBaseUrl");
    }
    if (config.liveUrl !== undefined) {
      assertStrictHttpsUrl(config.liveUrl, "GitHub Pages liveUrl");
    }
  }

  async deploy(
    input: DeployTargetInput,
    config: GitHubPagesDeployConfig,
  ): Promise<DeployReceipt> {
    this.validateConfig(config);
    input.signal?.throwIfAborted();

    const fetchFn = input.fetchImpl ?? globalThis.fetch;
    const apiBase = assertStrictHttpsUrl(
      config.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE,
      "GitHub apiBaseUrl",
    )
      .toString()
      .replace(/\/+$/, "");
    const branch = config.branch ?? "gh-pages";
    const entry = assertSafeRelativePosixPath(input.entry ?? "index.html");
    const repoPrefix = `${apiBase}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

    const audit = await auditPublishDirectory(input.artifactDir, {
      entry,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    const artifactDigestHex = input.artifactDigestHex ?? audit.contentFingerprint;
    const releaseMarker = buildReleaseMarker({
      provider: this.id,
      artifactDigestHex,
      ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
      contentFingerprint: audit.contentFingerprint,
      entry,
      fileCount: audit.fileCount,
      totalBytes: audit.totalBytes,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
    });

    const filesToCommit: Array<{ path: string; data: Buffer }> = [];
    for (const file of audit.files) {
      input.signal?.throwIfAborted();
      filesToCommit.push({
        path: file.path,
        data: await readFile(path.join(input.artifactDir, file.path)),
      });
    }
    const upsertCommitFile = (filePath: string, data: Buffer): void => {
      const idx = filesToCommit.findIndex((f) => f.path === filePath);
      if (idx >= 0) {
        filesToCommit[idx] = { path: filePath, data };
      } else {
        filesToCommit.push({ path: filePath, data });
      }
    };

    const markerBytes = Buffer.from(`${JSON.stringify(releaseMarker, null, 2)}\n`, "utf8");
    upsertCommitFile(PUBLISH_RELEASE_MARKER_PATH, markerBytes);

    if (config.includeNoJekyll ?? true) {
      upsertCommitFile(".nojekyll", Buffer.alloc(0));
    }
    if (config.cname !== undefined) {
      upsertCommitFile("CNAME", Buffer.from(`${config.cname.trim()}\n`, "utf8"));
    }

    try {
      // Step 1: Read current branch head (or 404 for first publish)
      const encodedBranchRef = branch
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const refRes = await githubJson<{ object?: { sha?: string } }>(
        fetchFn,
        `${repoPrefix}/git/ref/heads/${encodedBranchRef}`,
        config.token,
        { method: "GET" },
        true,
        input.signal,
      );
      const parentSha = refRes.data?.object?.sha;
      if (refRes.status !== 404 && !parentSha) {
        throw new Error("GitHub did not return a commit SHA for the existing publish branch");
      }
      if (parentSha) {
        await verifyPublishBranch(
          <T>(route: string) => githubJson<T>(fetchFn, `${repoPrefix}/git/${route}`, config.token, { method: "GET" }, false, input.signal),
          parentSha,
        );
      }

      // Step 2: Create blobs for every sealed file
      const treeItems: Array<{ path: string; mode: "100644"; type: "blob"; sha: string }> = [];
      for (const file of filesToCommit) {
        input.signal?.throwIfAborted();
        const blobRes = await githubJson<{ sha?: string }>(
          fetchFn,
          `${repoPrefix}/git/blobs`,
          config.token,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              content: file.data.toString("base64"),
              encoding: "base64",
            }),
          },
          false,
          input.signal,
        );
        if (!blobRes.data?.sha) {
          throw new Error(`GitHub Git Data API did not return a blob sha for ${file.path}`);
        }
        treeItems.push({
          path: file.path,
          mode: "100644",
          type: "blob",
          sha: blobRes.data.sha,
        });
      }

      // Step 3: Create clean snapshot tree (no base_tree so stale files are pruned)
      const treeRes = await githubJson<{ sha?: string }>(
        fetchFn,
        `${repoPrefix}/git/trees`,
        config.token,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tree: treeItems }),
        },
        false,
        input.signal,
      );
      if (!treeRes.data?.sha) {
        throw new Error("GitHub Git Data API did not return a tree sha");
      }

      // Step 4: Create commit
      const commitMessage =
        config.commitMessage?.trim() ||
        `PressMake publish ${releaseMarker.releaseId} (${artifactDigestHex.slice(0, 12)})`;
      const commitRes = await githubJson<{ sha?: string }>(
        fetchFn,
        `${repoPrefix}/git/commits`,
        config.token,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: commitMessage,
            tree: treeRes.data.sha,
            parents: parentSha ? [parentSha] : [],
          }),
        },
        false,
        input.signal,
      );
      if (!commitRes.data?.sha) {
        throw new Error("GitHub Git Data API did not return a commit sha");
      }
      const commitSha = commitRes.data.sha;

      // Step 5: Update existing branch ref or create new branch ref
      if (parentSha) {
        await githubJson<unknown>(
          fetchFn,
          `${repoPrefix}/git/refs/heads/${encodedBranchRef}`,
          config.token,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sha: commitSha, force: false }),
          },
          false,
          input.signal,
        );
      } else {
        await githubJson<unknown>(
          fetchFn,
          `${repoPrefix}/git/refs`,
          config.token,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commitSha }),
          },
          false,
          input.signal,
        );
      }

      const isUserOrOrgSite =
        config.repo.toLowerCase() === `${config.owner.toLowerCase()}.github.io`;
      const defaultLiveUrl = config.cname
        ? `https://${config.cname.trim()}/`
        : isUserOrOrgSite
          ? `https://${config.owner.toLowerCase()}.github.io/`
          : `https://${config.owner.toLowerCase()}.github.io/${config.repo}/`;
      const liveUrl = assertStrictHttpsUrl(
        config.liveUrl ?? defaultLiveUrl,
        "GitHub Pages liveUrl",
      ).toString();

      // Step 6: Post-deploy live check
      const live = await verifyUploadedDeployment(input, audit, releaseMarker, liveUrl, {
        ...(config.verifyMaxAttempts !== undefined ? { maxAttempts: config.verifyMaxAttempts } : {}),
        ...(config.verifyRetryDelayMs !== undefined ? { retryDelayMs: config.verifyRetryDelayMs } : {}),
      });

      const totalBytes = filesToCommit.reduce((sum, f) => sum + f.data.byteLength, 0);
      return {
        provider: this.id,
        deploymentId: commitSha,
        ...(input.sourceDigestHex !== undefined ? { sourceDigestHex: input.sourceDigestHex } : {}),
        artifactDigestHex,
        contentFingerprint: audit.contentFingerprint,
        releaseMarker,
        ...live,
        uploadedFileCount: filesToCommit.length,
        skippedFileCount: 0,
        totalBytes,
        publishedAt: releaseMarker.publishedAt,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(message, [config.token]));
    }
  }
}
