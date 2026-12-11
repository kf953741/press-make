import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createBuilderInvocation,
  MAC_DIR_NON_MACHO_SIGN_IGNORE,
  parseBuilderCliArgs,
} from "./run-builder.mjs";

const signing = {
  name: "A".repeat(40),
  team: "63ALH54858",
};

describe("run-builder CLI argument and macOS signing configuration", () => {
  it("parses --dir and --arch flags", () => {
    expect(parseBuilderCliArgs(["--dir", "--arch", "x64"])).toEqual({
      isDirOnly: true,
      arch: "x64",
    });
    expect(parseBuilderCliArgs([])).toEqual({
      isDirOnly: false,
      arch: process.arch,
    });
  });

  it("disables online TSA timestamps and skips non-Mach-O static assets for signed macOS --dir builds while preserving Developer ID identity", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { PATH: "/usr/bin", APPLE_ID: "secret-apple-id" },
    });

    expect(path.basename(plan.stageDir)).toBe("build-stage-signed");
    expect(plan.stageArgs).toEqual(["--platform", "darwin", "--arch", "arm64", "--signed-mac"]);
    expect(plan.requireMacTimestamp).toBe(false);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      "--config.mac.timestamp=none",
      `--config.mac.signIgnore=${MAC_DIR_NON_MACHO_SIGN_IGNORE}`,
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_NAME).toBe(signing.name);
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
    expect(plan.builderEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(plan.stageEnv.CSC_NAME).toBeUndefined();
    expect(plan.stageEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBeUndefined();
    expect(plan.stageEnv.APPLE_ID).toBeUndefined();
  });

  it("requires secure online TSA timestamps and full file coverage on --dir whenever Apple notarization credentials are active", () => {
    const keychainPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" },
    });

    expect(keychainPlan.shouldNotarize).toBe(true);
    expect(keychainPlan.requireMacTimestamp).toBe(true);
    expect(keychainPlan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(keychainPlan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
    expect(keychainPlan.builderArgs.some((arg) => arg.includes("signIgnore"))).toBe(false);
    expect(keychainPlan.stageEnv.APPLE_NOTARY_KEYCHAIN_PROFILE).toBeUndefined();
    expect(keychainPlan.builderEnv.APPLE_NOTARY_KEYCHAIN_PROFILE).toBe("pressmake-notary");

    const appleIdPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: {
        APPLE_ID: "dev@example.com",
        APPLE_APP_SPECIFIC_PASSWORD: "app-password",
        APPLE_TEAM_ID: signing.team,
        PRESSMAKE_MAC_TIMESTAMP: "0",
      },
    });
    expect(appleIdPlan.shouldNotarize).toBe(true);
    expect(appleIdPlan.requireMacTimestamp).toBe(true);
    expect(appleIdPlan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
    expect(appleIdPlan.builderArgs.some((arg) => arg.includes("signIgnore"))).toBe(false);
  });

  it("allows fast local --dir builds to skip timestamps only when notarization is explicitly opted out via PRESSMAKE_MAC_SKIP_NOTARIZE=1", () => {
    const fastLocalPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: {
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        PRESSMAKE_MAC_SKIP_NOTARIZE: "1",
      },
    });

    expect(fastLocalPlan.shouldNotarize).toBe(false);
    expect(fastLocalPlan.requireMacTimestamp).toBe(false);
    expect(fastLocalPlan.builderArgs).toContain("--config.mac.timestamp=none");
    expect(fastLocalPlan.builderArgs).toContain(`--config.mac.signIgnore=${MAC_DIR_NON_MACHO_SIGN_IGNORE}`);
    expect(fastLocalPlan.builderEnv.PRESSMAKE_MAC_SKIP_NOTARIZE).toBe("1");
    expect(fastLocalPlan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
    expect(fastLocalPlan.builderEnv.CSC_NAME).toBe(signing.name);

    // Formal dmg/zip releases NEVER skip timestamps even when PRESSMAKE_MAC_SKIP_NOTARIZE=1
    const releaseSkippedNotarize = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      signing,
      env: {
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        PRESSMAKE_MAC_SKIP_NOTARIZE: "1",
      },
    });
    expect(releaseSkippedNotarize.shouldNotarize).toBe(false);
    expect(releaseSkippedNotarize.requireMacTimestamp).toBe(true);
    expect(releaseSkippedNotarize.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
  });

  it("restores full online timestamps and file coverage on --dir when PRESSMAKE_MAC_TIMESTAMP=1", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { PRESSMAKE_MAC_TIMESTAMP: "1" },
    });

    expect(plan.requireMacTimestamp).toBe(true);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_NAME).toBe(signing.name);
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
  });

  it("always keeps full hardenedRuntime + online TSA timestamping for formal release dmg/zip builds", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      signing,
      env: { PRESSMAKE_MAC_TIMESTAMP: "0" },
    });

    expect(plan.requireMacTimestamp).toBe(true);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      "--mac",
      "dmg",
      "zip",
      "--arm64",
    ]);
    expect(plan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
    expect(plan.builderArgs.some((arg) => arg.includes("signIgnore"))).toBe(false);
  });

  it("keeps certificate-free macOS CI builds unsigned without Developer ID overrides", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing: null,
      env: { CSC_IDENTITY_AUTO_DISCOVERY: "false", CSC_NAME: "stale" },
    });

    expect(path.basename(plan.stageDir)).toBe("build-stage");
    expect(plan.stageArgs).toEqual(["--platform", "darwin", "--arch", "arm64"]);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(plan.builderEnv.CSC_NAME).toBeUndefined();
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBeUndefined();
  });

  it("keeps Windows and Linux target selection unchanged", () => {
    expect(
      createBuilderInvocation({ platform: "win32", arch: "x64", isDirOnly: true, signing: null, env: {} }).builderArgs,
    ).toEqual(["--config", "electron-builder.yml", "--publish", "never", "--win", "dir", "--x64"]);
    expect(
      createBuilderInvocation({ platform: "linux", arch: "x64", isDirOnly: false, signing: null, env: {} }).builderArgs,
    ).toEqual(["--config", "electron-builder.yml", "--publish", "never", "--linux", "AppImage", "--x64"]);
  });

  it("only ignores non-Mach-O static resource files and never skips Mach-O binaries or bundles", () => {
    const ignoreRe = new RegExp(MAC_DIR_NON_MACHO_SIGN_IGNORE);

    for (const staticResource of [
      "Contents/Frameworks/Electron Framework.framework/Resources/uk.lproj/locale.pak",
      "Contents/Frameworks/Electron Framework.framework/Resources/icudtl.dat",
      "Contents/Frameworks/Electron Framework.framework/Resources/v8_context_snapshot.arm64.bin",
      "Contents/Frameworks/Electron Framework.framework/Resources/MainMenu.nib",
      "Contents/Resources/icon.icns",
      "Contents/Resources/pressmake-runtime/art-kit/hdri/night-city.hdr",
      "Contents/Resources/pressmake-runtime/art-kit/models/city_kit.glb",
      "Contents/Resources/pressmake-runtime/art-kit/pbr/asphalt_diff.jpg",
      "Contents/Resources/pressmake-runtime/templates/sunlit-cove/assets/hero-boat.png",
      "Contents/Resources/pressmake-runtime/engine-libs/three/examples/fonts/ttf/kenpixel.ttf",
      "Contents/Resources/pressmake-runtime/worker/behavior-module-quickjs.wasm",
    ]) {
      expect(ignoreRe.test(staticResource)).toBe(true);
    }

    for (const executableOrBundle of [
      "Contents/MacOS/Press Make",
      "Contents/Frameworks/Press Make Helper.app",
      "Contents/Frameworks/Press Make Helper (Renderer).app/Contents/MacOS/Press Make Helper (Renderer)",
      "Contents/Frameworks/Electron Framework.framework",
      "Contents/Frameworks/Electron Framework.framework/Electron Framework",
      "Contents/Frameworks/Electron Framework.framework/Libraries/libffmpeg.dylib",
      "Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler",
      "Contents/Frameworks/Squirrel.framework/Resources/ShipIt",
      "Contents/Resources/app.asar",
      "Contents/Resources/pressmake-runtime/sharp/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.6.node",
      "Contents/Resources/pressmake-runtime/sharp/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.8.dylib",
      "Contents/Resources/pressmake-runtime/worker/node_modules/@esbuild/darwin-arm64/bin/esbuild",
    ]) {
      expect(ignoreRe.test(executableOrBundle)).toBe(false);
    }
  });
});
