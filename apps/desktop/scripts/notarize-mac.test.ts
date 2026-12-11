import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, rmMock, verifyMacAppMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  rmMock: vi.fn(),
  verifyMacAppMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: spawnMock }));
vi.mock("node:fs/promises", () => ({ rm: rmMock }));
vi.mock("./verify-mac-app.mjs", () => ({ verifyMacApp: verifyMacAppMock }));

import notarizeMacApp, {
  MAC_SKIP_NOTARIZE_ENV,
  resolveMacNotarizationConfig,
} from "./notarize-mac.mjs";

function makeSpawnSuccess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn();
  queueMicrotask(() => {
    child.emit("close", 0, null);
  });
  return child;
}

const signedContext = {
  electronPlatformName: "darwin",
  appOutDir: "/tmp/release/signed/mac-arm64",
  packager: {
    forceCodeSigning: true,
    appInfo: { productFilename: "Press Make" },
  },
};

const expectedAppPath = path.join(signedContext.appOutDir, "Press Make.app");

beforeEach(() => {
  spawnMock.mockReset();
  rmMock.mockReset();
  verifyMacAppMock.mockReset();
  spawnMock.mockImplementation(() => makeSpawnSuccess());
  rmMock.mockResolvedValue(undefined);
  verifyMacAppMock.mockResolvedValue("63ALH54858");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("notarize-mac hook and shared notarization gating", () => {
  it("resolves notarization config consistently for keychain profiles, Apple ID creds, and explicit skip opt-out", () => {
    expect(resolveMacNotarizationConfig({ APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" })).toMatchObject({
      hasCredentials: true,
      skipNotarize: false,
      shouldNotarize: true,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        [MAC_SKIP_NOTARIZE_ENV]: "1",
      }),
    ).toMatchObject({
      hasCredentials: true,
      skipNotarize: true,
      shouldNotarize: false,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_ID: "dev@example.com",
        APPLE_APP_SPECIFIC_PASSWORD: "secret",
        APPLE_TEAM_ID: "63ALH54858",
      }),
    ).toMatchObject({
      hasCredentials: true,
      skipNotarize: false,
      shouldNotarize: true,
    });
    expect(resolveMacNotarizationConfig({ APPLE_ID: "partial-only" })).toMatchObject({
      hasCredentials: false,
      skipNotarize: false,
      shouldNotarize: false,
    });
  });

  it("verifies Developer ID signature and submits + staples when notarization credentials are configured", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    await notarizeMacApp(signedContext);

    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(expectedAppPath, "63ALH54858");
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("ditto");
    expect(spawnMock.mock.calls[1]?.[0]).toBe("xcrun");
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["notarytool", "submit", "--keychain-profile", "pressmake-notary", "--wait"]),
    );
    expect(spawnMock.mock.calls[2]).toEqual(
      expect.arrayContaining(["xcrun", ["stapler", "staple", expectedAppPath]]),
    );
    expect(rmMock).toHaveBeenCalledTimes(1);
  });

  it("still enforces Developer ID deep signature verification while skipping Apple notarization when PRESSMAKE_MAC_SKIP_NOTARIZE=1", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "1");

    await notarizeMacApp(signedContext);

    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(expectedAppPath, "63ALH54858");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails closed when Developer ID signature verification fails even if notarization is skipped", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "1");
    verifyMacAppMock.mockRejectedValueOnce(new Error("Invalid Press Make signature. Signing team mismatch."));

    await expect(notarizeMacApp(signedContext)).rejects.toThrow("Signing team mismatch");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
