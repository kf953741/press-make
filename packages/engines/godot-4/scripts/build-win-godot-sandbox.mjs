import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourcePath = fileURLToPath(new URL("../native/pressmake-godot-sandbox.cs", import.meta.url));
const outputPath = fileURLToPath(new URL("../dist/bin/pressmake-godot-sandbox.exe", import.meta.url));

export function buildWindowsGodotSandbox(arch = process.arch) {
  if (process.platform !== "win32") return;
  const winDir = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const cscCandidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const csc = cscCandidates.find((p) => existsSync(p));
  if (!csc) {
    throw new Error(`Windows .NET csc.exe not found (checked: ${cscCandidates.join(", ")})`);
  }
  mkdirSync(path.dirname(outputPath), { recursive: true });
  rmSync(outputPath, { force: true });
  const platformFlag = arch === "x64" ? "/platform:x64" : "/platform:anycpu";
  const res = spawnSync(
    csc,
    ["/nologo", "/optimize+", "/target:exe", platformFlag, `/out:${outputPath}`, sourcePath],
    { encoding: "utf8", windowsHide: true, timeout: 45_000 },
  );
  if (res.status !== 0 || !existsSync(outputPath)) {
    throw new Error(
      `Failed to compile pressmake-godot-sandbox.exe via ${csc}: ${(res.stderr + res.stdout).trim()}`,
    );
  }
  console.log(`Built pressmake-godot-sandbox.exe for Windows ${arch}`);
  return outputPath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildWindowsGodotSandbox();
}
