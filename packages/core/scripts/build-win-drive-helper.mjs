import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourcePath = fileURLToPath(new URL("../native/pressmake-drive-type.c", import.meta.url));
const outputPath = fileURLToPath(new URL("../dist/bin/pressmake-drive-type.exe", import.meta.url));
const source = path.basename(sourcePath);
const exe = path.basename(outputPath);

export function buildWindowsDriveHelper(arch = process.arch) {
  if (process.platform !== "win32") return;
  const cpu = { x64: "x86_64", arm64: "aarch64" }[arch];
  const machine = { x64: 0x8664, arm64: 0xaa64 }[arch];
  if (!cpu) throw new Error(`Unsupported Windows drive helper architecture: ${arch}`);

  const cwd = mkdtempSync(path.join(os.tmpdir(), "pressmake-drive-build-"));
  const built = path.join(cwd, exe);
  const failures = [];
  try {
    copyFileSync(sourcePath, path.join(cwd, source));
    const run = (command, args, extraOptions) =>
      spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 45_000, ...extraOptions });
    const tryCompile = (label, command, args, options) => {
      rmSync(built, { force: true });
      const result = run(command, args, options);
      if (result.status === 0) {
        try {
          const pe = readFileSync(built);
          const header = pe.readUInt32LE(0x3c);
          if (pe.readUInt16LE(0) === 0x5a4d &&
              pe.readUInt32LE(header) === 0x4550 &&
              pe.readUInt16LE(header + 4) === machine) {
            mkdirSync(path.dirname(outputPath), { recursive: true });
            copyFileSync(built, outputPath);
            console.log(`Built ${exe} for Windows ${arch} with ${label}`);
            return true;
          }
          failures.push(`${label}: output does not target Windows ${arch}`);
        } catch (err) {
          failures.push(`${label}: ${err.message}`);
        }
      } else {
        failures.push(`${label}: ${result.error?.message || (result.stderr + result.stdout).trim()}`);
      }
      return false;
    };

    const common = ["-Os", "-fno-stack-protector", "-nostdlib", source, "-o", exe];
    const gnuLink = ["-Wl,-e,mainCRTStartup", "-Wl,--subsystem,console", "-lkernel32"];
    if (tryCompile("clang (Windows SDK)", "clang.exe", [
      `--target=${cpu}-pc-windows-msvc`, "-fuse-ld=lld", ...common,
      "-Xlinker", "/entry:mainCRTStartup", "-Xlinker", "/subsystem:console", "-lkernel32",
    ]) || tryCompile("clang (MinGW)", "clang.exe", [
      `--target=${cpu}-w64-windows-gnu`, ...common, ...gnuLink,
    ]) || tryCompile("target GCC", `${cpu}-w64-mingw32-gcc.exe`, [...common, ...gnuLink])
      || tryCompile("GCC", "gcc.exe", [...common, ...gnuLink])) {
      return outputPath;
    }

    const clArgs = [
      "/nologo", "/TC", "/Os", "/GS-", "/Zl", source, `/Fe${exe}`, "/link",
      "/NODEFAULTLIB", "/ENTRY:mainCRTStartup", "/SUBSYSTEM:CONSOLE",
      `/MACHINE:${arch.toUpperCase()}`, "kernel32.lib",
    ];
    if (tryCompile("MSVC (configured environment)", "cl.exe", clArgs)) return outputPath;

    const vswhere = path.join(
      process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      "Microsoft Visual Studio", "Installer", "vswhere.exe",
    );
    const found = run(vswhere, [
      "-latest", "-products", "*", "-find", "VC\\Auxiliary\\Build\\vcvarsall.bat",
    ]);
    const vcvars = found.status === 0 ? found.stdout.trim() : "";
    const targets = arch === "arm64" ? ["arm64", "amd64_arm64"] : ["amd64"];
    if (vcvars) {
      const cmd = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
      for (const target of targets) {
        if (tryCompile(`MSVC (vcvarsall ${target})`, cmd, [
          "/d", "/s", "/c", `"call "${vcvars}" ${target} >nul && cl.exe ${clArgs.join(" ")}"`,
        ], { windowsVerbatimArguments: true })) {
          return outputPath;
        }
      }
    } else {
      failures.push("vswhere: no Visual Studio vcvarsall.bat found");
    }
    throw new Error(`Unable to build ${exe} for Windows ${arch}:\n${failures.join("\n")}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildWindowsDriveHelper();
}
