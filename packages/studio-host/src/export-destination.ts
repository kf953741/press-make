import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPathSync,
  renameWithWindowsRetry,
} from "@pressmake/core";

export interface ExportDestinationOptions {
  authorizedRoot?: string;
  driveHelperPath?: string;
  signal?: AbortSignal;
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Export path must stay inside the authorized export directory");
  }
}

export async function writeAtomicExportFile(
  outPath: string,
  data: Buffer,
  opts?: ExportDestinationOptions,
): Promise<string> {
  const options = opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : undefined;
  const requested = await assertLocalNonNetworkRootAsync(outPath, options);
  const requestedDir = path.dirname(requested);
  const root = opts?.authorizedRoot ? path.resolve(opts.authorizedRoot) : null;

  opts?.signal?.throwIfAborted();
  if (root) assertInside(root, requested);
  assertNoSymlinkPathSync(requested, { leaf: "file", allowMissing: true });
  await mkdir(requestedDir, { recursive: true });
  assertNoSymlinkPathSync(requested, { leaf: "file", allowMissing: true });
  const outDir = realpathSync(requestedDir);
  const dest = path.join(outDir, path.basename(requested));
  const canonicalRoot = root ? realpathSync(root) : null;
  if (canonicalRoot) assertInside(canonicalRoot, dest);
  assertNoSymlinkPathSync(dest, { leaf: "file", allowMissing: true });

  const parent = lstatSync(outDir, { bigint: true });
  const tmpPath = path.join(outDir, `.pm-export-${randomUUID()}.tmp`);
  let temporary: { dev: bigint; ino: bigint } | undefined;
  const sameDirectory = () => {
    const current = lstatSync(outDir, { bigint: true });
    return current.isDirectory() && current.dev === parent.dev && current.ino === parent.ino;
  };
  const ownsTemporary = () => {
    const current = lstatSync(tmpPath, { bigint: true, throwIfNoEntry: false });
    return temporary && current?.isFile() && current.dev === temporary.dev && current.ino === temporary.ino;
  };
  try {
    const file = await open(tmpPath, "wx");
    try {
      temporary = await file.stat({ bigint: true });
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }

    await renameWithWindowsRetry(tmpPath, dest, opts?.signal, () => {
      assertNoSymlinkPathSync(requested, { leaf: "file", allowMissing: true });
      assertNoSymlinkPathSync(dest, { leaf: "file", allowMissing: true });
      if (path.relative(outDir, realpathSync(requestedDir)) !== "" || !sameDirectory() || !ownsTemporary()) {
        throw new Error("Output directory or temporary file changed during export");
      }
      if (root && canonicalRoot) {
        if (path.relative(canonicalRoot, realpathSync(root)) !== "") {
          throw new Error("Authorized export directory changed during export");
        }
        assertInside(canonicalRoot, dest);
      }
    });
  } catch (err) {
    try {
      assertNoSymlinkPathSync(outDir, { leaf: "directory" });
      if (sameDirectory() && ownsTemporary()) await rm(tmpPath, { force: true });
    } catch {
      // The authorized parent disappeared or changed. Leave its replacement alone.
    }
    throw err;
  }
  return dest;
}
