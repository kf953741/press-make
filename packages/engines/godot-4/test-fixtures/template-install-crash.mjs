import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const [folder, archiveBase64, stopAfter] = process.argv.slice(2);
const archive = Buffer.from(archiveBase64, "base64");
const journalName = ".pressmake-install-tx.json";
const { linkSync, readFileSync } = fs;
const { rename } = fs.promises;
let ownerPublished = false;
let publishedMoves = 0;

fs.linkSync = (source, dest) => {
  if (path.basename(dest) === ".pressmake-install.lock") {
    const record = JSON.parse(readFileSync(source, "utf8"));
    assert.equal(record.pid, process.pid);
    assert.ok(record.runId && Number.isFinite(Date.parse(record.startedAt)));
    linkSync(source, dest);
    assert.equal(readFileSync(dest, "utf8"), readFileSync(source, "utf8"));
    ownerPublished = true;
    return;
  }
  linkSync(source, dest);
};

fs.promises.rename = async (source, dest) => {
  assert.ok(ownerPublished);
  await rename(source, dest);
  const journal = JSON.parse(readFileSync(path.join(folder, journalName), "utf8"));
  if (path.basename(dest) === journalName) {
    if (stopAfter === "committed" && journal.phase === "committed") process.exit(86);
    return;
  }
  assert.equal(journal.phase, "publishing");
  assert.deepEqual(journal.targets.map(({ dest }) => dest), [
    "web_nothreads_release.zip",
    "web_nothreads_debug.zip",
    "pressmake-web-templates.json",
  ]);
  if (++publishedMoves === Number(stopAfter)) process.exit(86);
};
syncBuiltinESMExports();

const { installGodotWebTemplates } = await import("../dist/index.js");
await installGodotWebTemplates("4.3.stable.official", {
  folder,
  url: "https://fixture.invalid/templates.tpz",
  fetcher: async (_url, options) => {
    if (options.method === "HEAD") {
      return new Response(null, { headers: { "content-length": String(archive.length) } });
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(options.headers).get("range"));
    return new Response(archive.subarray(Number(from), Number(to) + 1), {
      status: 206,
      headers: { "content-range": `bytes ${from}-${to}/${archive.length}` },
    });
  },
});
