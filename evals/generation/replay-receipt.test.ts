import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExternalOutput, parseReplayArgs } from "../../scripts/replay-receipt.mjs";

describe("sealed receipt replay flags and archive protection", () => {
  it("requires explicit opt-in and fresh output for browser execution; never makes output in verify mode", () => {
    expect(parseReplayArgs(["--receipt", "report.json"])).toMatchObject({
      receipt: path.resolve("report.json"), run: false,
    });
    expect(() => parseReplayArgs(["--receipt", "report.json", "--out", "tmp-proof"])).toThrow(/require.*--run/);
    expect(() => parseReplayArgs(["--receipt", "report.json", "--run"])).toThrow(/requires --run --out/);
    expect(() => parseReplayArgs(["--receipt", "report.json", "--measure-frame-cadence"])).toThrow(/require.*--run/);
    expect(parseReplayArgs(["--receipt", "report.json", "--run", "--out", "tmp-proof", "--measure-frame-cadence"]))
      .toMatchObject({ run: true, out: path.resolve("tmp-proof"), measureFrameCadence: true });
  });

  it.each(["0", "-1", "2.0", "9007199254740992", "NaN"])("rejects a bad revision exactly: %s", revision => {
    expect(() => parseReplayArgs(["--receipt", "report.json", "--revision=" + revision])).toThrow(/positive integer/);
  });

  it("rejects parent aliases and case-folded targets but allows an external path sharing the prefix", () => {
    const drive = path.posix;
    expect(() => checkExternalOutput("/local/Archive", "/local/Archive", drive)).toThrow(/outside/);
    expect(() => checkExternalOutput("/local/Archive", "/local/archive/proof", drive)).toThrow(/outside/);
    expect(() => checkExternalOutput("/local/Archive", "/local/TEMP/../Archive/proof", drive)).toThrow(/outside/);
    expect(() => checkExternalOutput("/local/Archive", "/local/Archive-new/proof", drive)).not.toThrow();
    expect(() => checkExternalOutput("C:\\Project", "c:\\project\\nested", path.win32)).toThrow(/outside/);
    expect(() => checkExternalOutput("C:\\Project", "D:\\Replay", path.win32)).not.toThrow();
  });

  it("CLI help is safe without loading build output, and unknown publish flags are rejected", () => {
    const script = fileURLToPath(new URL("../../scripts/replay-receipt.mjs", import.meta.url));
    const help = execFileSync(process.execPath, [script, "--help"], { encoding: "utf8" });
    expect(help).toContain("--run --out <fresh external dir>");
    const bad = spawnSync(process.execPath, [script, "--publish"], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/Unknown|Unexpected/);

    // Symlinked CLI invocation must still run rather than silently exiting 0.
    const linkDir = mkdtempSync(path.join(tmpdir(), "pressmake-replay-link-"));
    try {
      const linkPath = path.join(linkDir, "replay-link.mjs");
      symlinkSync(script, linkPath);
      const viaLink = execFileSync(process.execPath, [linkPath, "--help"], { encoding: "utf8" });
      expect(viaLink).toContain("--require-same-source-head");
    } finally { rmSync(linkDir, { recursive: true, force: true }); }
  });

  it("does not create output within a receipt archive even if the input report is invalid", () => {
    const script = fileURLToPath(new URL("../../scripts/replay-receipt.mjs", import.meta.url));
    const dir = mkdtempSync(path.join(tmpdir(), "pressmake-replay-test-"));
    const project = path.join(dir, "game");
    const receipt = path.join(dir, "report.json");
    const forbidden = path.join(dir, "replay");
    try {
      mkdirSync(project);
      writeFileSync(receipt, JSON.stringify({ status: "plan-only" }));
      const result = spawnSync(process.execPath, [script, "--receipt", receipt, "--run", "--out", forbidden], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/outside the archived project and receipt directory/);
      expect(readdirSync(dir).sort()).toEqual(["game", "report.json"]);
      const verify = spawnSync(process.execPath, [script, "--receipt", receipt], { encoding: "utf8" });
      expect(verify.status).toBe(1);
      expect(verify.stderr).toMatch(/native playable generation receipt/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
