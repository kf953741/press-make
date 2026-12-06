import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import {
  isExcludedLanIpv4,
  isValidLanIpv4,
  isVirtualLanInterfaceName,
  lanIpv4Priority,
  selectLanIpv4Addresses,
} from "./lan-network.js";

function nic(address: string, netmask = "255.255.255.0", internal = false): os.NetworkInterfaceInfo {
  return {
    address,
    netmask,
    family: "IPv4",
    mac: "aa:bb:cc:dd:ee:ff",
    internal,
    cidr: `${address}/24`,
  };
}

describe("LAN IPv4 smart filtering, sorting & per-URL QR generation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects virtual/tunnel interfaces, TEST-NET, Fake-IP, CGNAT, Link-Local, loopback, and .0/.255 host octets", () => {
    for (const iface of [
      "lo0",
      "utun0",
      "utun4",
      "tun0",
      "tap0",
      "bridge0",
      "bridge100",
      "vmenet0",
      "vmnet8",
      "vboxnet0",
      "docker0",
      "awdl0",
      "llw0",
      "anpi0",
      "gif0",
      "stf0",
      "tailscale0",
      "zt0",
      "wg0",
    ]) {
      expect(isVirtualLanInterfaceName(iface), iface).toBe(true);
    }
    expect(isVirtualLanInterfaceName("en0")).toBe(false);
    expect(isVirtualLanInterfaceName("en1")).toBe(false);
    expect(isVirtualLanInterfaceName("Wi-Fi")).toBe(false);

    for (const badIp of [
      "192.0.2.1",
      "198.51.100.42",
      "203.0.113.9",
      "198.18.0.1",
      "198.19.12.34",
      "100.64.0.1",
      "100.100.55.10",
      "169.254.12.34",
      "127.0.0.1",
      "192.168.97.0",
      "192.168.31.255",
      "0.0.0.0",
      "224.0.0.1",
    ]) {
      expect(isExcludedLanIpv4(badIp), badIp).toBe(true);
      expect(isValidLanIpv4(badIp), badIp).toBe(false);
    }

    expect(isValidLanIpv4("192.168.31.239")).toBe(true);
    expect(isValidLanIpv4("10.0.0.15")).toBe(true);
    expect(isValidLanIpv4("172.20.10.2")).toBe(true);
    expect(lanIpv4Priority("192.168.31.239")).toBeLessThan(lanIpv4Priority("10.0.0.15"));
    expect(lanIpv4Priority("10.0.0.15")).toBeLessThan(lanIpv4Priority("172.20.10.2"));
  });

  it("ranks real Wi-Fi en0 first and strips virtual/proxy/invalid entries from real-world multi-NIC tables", () => {
    const table: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo0: [nic("127.0.0.1", "255.0.0.0", true)],
      utun0: [nic("198.18.0.1", "255.254.0.0")],
      utun3: [nic("192.0.2.1", "255.255.255.0")],
      tailscale0: [nic("100.64.20.8", "255.192.0.0")],
      bridge100: [nic("192.168.97.0", "255.255.255.0"), nic("192.168.139.3", "255.255.255.0")],
      vmenet0: [nic("192.168.64.1", "255.255.255.0")],
      awdl0: [nic("169.254.44.9", "255.255.0.0")],
      en7: [nic("192.168.139.3", "255.255.255.0")],
      en0: [nic("192.168.31.239", "255.255.255.0")],
    };

    // Even without a default-route hint, en0 Wi-Fi beats secondary en7 ("192.168.139.3")
    expect(selectLanIpv4Addresses({ networkInterfaces: table })).toEqual([
      "192.168.31.239",
      "192.168.139.3",
    ]);

    // When VPN/proxy TUN IP is reported as defaultRouteIp, it is ignored and real en0 stays #1
    expect(
      selectLanIpv4Addresses({ networkInterfaces: table, defaultRouteIp: "198.18.0.1" }),
    ).toEqual(["192.168.31.239", "192.168.139.3"]);

    // When a real physical Ethernet NIC is the active default route, it ranks #1
    const dualPhysical: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      en0: [nic("192.168.31.239")],
      en1: [nic("10.0.0.25")],
    };
    expect(
      selectLanIpv4Addresses({ networkInterfaces: dualPhysical, defaultRouteIp: "10.0.0.25" }),
    ).toEqual(["10.0.0.25", "192.168.31.239"]);
  });

  it("safely falls back only to a valid private LAN IP and never leaks 192.0.2.1 or .0 addresses", () => {
    const onlyVirtualAndInvalid: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      utun0: [nic("192.0.2.1")],
      bridge100: [nic("192.168.97.0")],
      docker0: [nic("172.17.0.1")],
    };
    expect(selectLanIpv4Addresses({ networkInterfaces: onlyVirtualAndInvalid })).toEqual([]);
    expect(
      selectLanIpv4Addresses({ networkInterfaces: onlyVirtualAndInvalid, defaultRouteIp: "192.0.2.1" }),
    ).toEqual([]);
    expect(
      selectLanIpv4Addresses({ networkInterfaces: onlyVirtualAndInvalid, defaultRouteIp: "192.168.97.0" }),
    ).toEqual([]);
    expect(
      selectLanIpv4Addresses({ networkInterfaces: onlyVirtualAndInvalid, defaultRouteIp: "192.168.31.88" }),
    ).toEqual(["192.168.31.88"]);
  });

  it("generates distinct scannable QR SVGs for every valid physical LAN URL in StudioHost.startLanPreview", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-lan-qr-multi-"));
    const projDir = path.join(tmpRoot, "proj");
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      utun0: [nic("192.0.2.1")],
      bridge100: [nic("192.168.97.0")],
      en0: [nic("192.168.31.239")],
      en1: [nic("10.0.0.18")],
    });

    const passPlaytest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        const frameDir = path.join(tmpRoot, "frames");
        await mkdir(frameDir, { recursive: true });
        const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
        await Promise.all(
          params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), Buffer.from("png"))),
        );
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-${Date.now().toString(36)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: frameFor(vp.id),
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 10,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({ playtest: passPlaytest });
    try {
      const created = await host.createProject({
        targetDir: projDir,
        name: "Multi NIC QR Test",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed).toBe(true);

      const lan = await host.startLanPreview(ids);
      expect(lan.hostIp).toBe("192.168.31.239");
      expect(lan.allUrls).toHaveLength(2);
      expect(lan.allUrls[0]).toContain("http://192.168.31.239:");
      expect(lan.allUrls[1]).toContain("http://10.0.0.18:");
      expect(lan.allUrls.join(" ")).not.toContain("192.0.2.1");
      expect(lan.allUrls.join(" ")).not.toContain("192.168.97.0");

      expect(lan.qrSvgByUrl).toBeDefined();
      const primaryQr = lan.qrSvgByUrl?.[lan.allUrls[0]!];
      const secondaryQr = lan.qrSvgByUrl?.[lan.allUrls[1]!];
      expect(primaryQr).toBe(lan.qrSvg);
      expect(primaryQr).toContain("<svg");
      expect(secondaryQr).toContain("<svg");
      expect(secondaryQr).not.toBe(primaryQr);
    } finally {
      await host.closeProject();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);
});
