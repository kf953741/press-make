import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import notarizeMacApp from "./notarize-mac.mjs";
import { verifyMacApp } from "./verify-mac-app.mjs";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("node:util", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:util")>()),
  promisify: () => run,
}));

const bundle = "/tmp/Press Make.app";
const team = "AAAAA00000";
const stableRequirement =
  'identifier "com.pressmake.desktop" and anchor apple generic ' +
  "and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ " +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ " +
  `and certificate leaf[subject.OU] = "${team}"`;

beforeEach(() => {
  run.mockReset();
  run.mockImplementation(async (_binary: string, args: string[]) => {
    if (args[0] === "-extract") return { stdout: "com.pressmake.desktop\n" };
    if (args[0] === "-dv") return { stderr: `TeamIdentifier=${team}\n` };
    if (args[0] === "-d") return { stdout: `designated => ${stableRequirement}\n` };
    return {};
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("macOS installation signature gate", () => {
  it("checks the signed bundle and every architecture against a stable Developer ID requirement", async () => {
    await expect(verifyMacApp(bundle, team)).resolves.toBe(team);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify", "--deep", "--strict", "--all-architectures", bundle,
    ]);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify", "-R", `=${stableRequirement.replaceAll("/* exists */", "exists")}`, bundle,
    ]);
  });

  it("rejects preview identifiers and signatures from a different team", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.preview\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Expected the com.pressmake.desktop");
    await expect(verifyMacApp(bundle, "BBBBB11111")).rejects.toThrow("Signing team mismatch");
  });

  it("rejects an ad hoc signature or a requirement tied to one code hash", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stderr: "Signature=adhoc\nTeamIdentifier=not set\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Signing team mismatch");

    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stderr: `TeamIdentifier=${team}\n` })
      .mockResolvedValueOnce({ stdout: "designated => cdhash H\"0000000000000000000000000000000000000000\"\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Designated requirement mismatch");
  });

  it("rejects tampered nested code and hides certificate information in system errors", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stderr: `TeamIdentifier=${team}\n` })
      .mockResolvedValueOnce({ stdout: `designated => ${stableRequirement}\n` })
      .mockRejectedValueOnce(new Error("nested signature invalid, Developer ID Application: fixture signatory"));
    await expect(verifyMacApp(bundle, team)).rejects.toThrow(/^Press Make failed macOS signature verification$/);
  });

  it("lets the certificate-free macOS CI smoke build run even when electron-builder calls afterSign", async () => {
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false");
    vi.stubEnv("CSC_NAME", undefined);
    vi.stubEnv("CSC_LINK", undefined);
    await notarizeMacApp({ electronPlatformName: "darwin", packager: { forceCodeSigning: false } });
    expect(run).not.toHaveBeenCalled();
  });
});
