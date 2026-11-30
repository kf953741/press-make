#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runCliCommand } from "./workspace.js";

export * from "./workspace.js";
export * from "./mcp-server.js";
export { parseMcpEntryArgs, runStandaloneMcpEntry } from "./mcp-entry.js";

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isDirectEntrypoint()) {
  runCliCommand(process.argv.slice(2)).then((res) => {
    if (res.stdout) process.stdout.write(`${res.stdout}\n`);
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
    process.exitCode = res.exitCode;
  });
}
