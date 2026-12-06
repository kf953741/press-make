import { linkSync, lstatSync, realpathSync, unlinkSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertNoSymlinkPathSync, renameWithWindowsRetry } from "@pressmake/core";

export const PROJECT_COVER_EXTENSIONS = [".png", ".webp", ".jpg"] as const;

export async function writeProjectCoverFile(
  projectDir: string,
  extension: (typeof PROJECT_COVER_EXTENSIONS)[number],
  bytes: Buffer,
  { onlyIfMissing = false } = {},
): Promise<string> {
  if (!PROJECT_COVER_EXTENSIONS.includes(extension)) throw new Error("Unsupported cover extension");
  const root = path.resolve(projectDir);
  const metaDir = path.join(root, ".pressmake");
  assertNoSymlinkPathSync(metaDir, { leaf: "directory" });
  const canonicalRoot = realpathSync(root);
  const parent = realpathSync(metaDir);
  if (path.relative(canonicalRoot, parent).toLowerCase() !== ".pressmake") {
    throw new Error("Cover directory must be inside the project");
  }
  const project = lstatSync(root, { bigint: true });
  const directory = lstatSync(metaDir, { bigint: true });
  const target = path.join(parent, `cover${extension}`);
  const tmp = path.join(parent, `.cover-${randomUUID()}.tmp`);

  const checkDirectory = () => {
    assertNoSymlinkPathSync(parent, { leaf: "directory" });
    const currentRoot = lstatSync(canonicalRoot, { bigint: true });
    const current = lstatSync(parent, { bigint: true });
    if (!project.isDirectory() || currentRoot.dev !== project.dev || currentRoot.ino !== project.ino ||
        !directory.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) {
      throw new Error("Project metadata directory changed while saving a cover");
    }
  };
  const hasCover = () => PROJECT_COVER_EXTENSIONS.some((ext) => {
    const entry = lstatSync(path.join(parent, `cover${ext}`), { throwIfNoEntry: false });
    return entry?.isFile() && entry.size > 0;
  });
  checkDirectory();
  assertNoSymlinkPathSync(target, { leaf: "file", allowMissing: true });
  if (onlyIfMissing && hasCover()) return target;

  const handle = await open(tmp, "wx", 0o600);
  let temporary: BigIntStats | undefined;
  const checkTemporary = () => {
    checkDirectory();
    const current = lstatSync(tmp, { bigint: true });
    if (!temporary || !current.isFile() || current.dev !== temporary.dev || current.ino !== temporary.ino) {
      throw new Error("Temporary cover file changed while saving a cover");
    }
  };
  const checkBeforePublish = () => {
    checkTemporary();
    assertNoSymlinkPathSync(target, { leaf: "file", allowMissing: true });
  };
  try {
    try {
      temporary = await handle.stat({ bigint: true });
      checkTemporary();
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (onlyIfMissing) {
      checkBeforePublish();
      // Linking publishes the complete file atomically and cannot replace a concurrent capture.
      if (!hasCover()) linkSync(tmp, target);
    } else {
      await renameWithWindowsRetry(tmp, target, undefined, checkBeforePublish);
    }
    return target;
  } finally {
    try {
      checkTemporary();
      unlinkSync(tmp);
    } catch {
      // The rename may have removed it already. Never clean up through a replaced path.
    }
  }
}
