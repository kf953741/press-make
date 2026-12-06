import dgram from "node:dgram";
import os from "node:os";

export const VIRTUAL_LAN_INTERFACE_RE =
  /^(lo\d*$|utun|tun|tap|bridge|vmenet|vmnet|vboxnet|docker|awdl|llw|anpi|gif|stf|tailscale|zt|wg|veth|virbr|br-|feth|vEthernet|VMware|VirtualBox|Wintun|WireGuard|Npcap)/i;

const IPV4_STRICT_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const match = IPV4_STRICT_RE.exec(ip.trim());
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (
    !Number.isInteger(a) || a < 0 || a > 255 ||
    !Number.isInteger(b) || b < 0 || b > 255 ||
    !Number.isInteger(c) || c < 0 || c > 255 ||
    !Number.isInteger(d) || d < 0 || d > 255
  ) {
    return null;
  }
  // Reject leading-zero ambiguous octets like "010.0.0.1"
  if (
    String(a) !== match[1] ||
    String(b) !== match[2] ||
    String(c) !== match[3] ||
    String(d) !== match[4]
  ) {
    return null;
  }
  return [a, b, c, d];
}

function octetsToUint32([a, b, c, d]: [number, number, number, number]): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

export function isPrivateRfc1918Ipv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function isVirtualLanInterfaceName(ifaceName: string): boolean {
  const clean = ifaceName.trim();
  if (!clean) return true;
  return VIRTUAL_LAN_INTERFACE_RE.test(clean);
}

/**
 * Returns true if `ip` must NEVER be offered as a phone-scannable LAN share address:
 * - Unspecified (`0.0.0.0/8`), loopback (`127.0.0.0/8`), link-local (`169.254.0.0/16`)
 * - CGNAT / Tailscale (`100.64.0.0/10`)
 * - RFC 5737 TEST-NET (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`)
 * - Proxy Fake-IP / RFC 2544 benchmarking (`198.18.0.0/15`)
 * - Multicast / reserved (`224.0.0.0+`)
 * - Illegal unicast host octets (`.0` or `.255`) or subnet network/broadcast addresses
 */
export function isExcludedLanIpv4(ip: string, netmask?: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c, d] = octets;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 Proxy Fake-IP / benchmark
  if (a >= 224) return true; // Multicast & reserved
  if (d === 0 || d === 255) return true; // Non-unicast .0 / .255 host octet (e.g., 192.168.97.0)

  if (netmask) {
    const maskOctets = parseIpv4Octets(netmask);
    if (maskOctets) {
      const maskInt = octetsToUint32(maskOctets);
      const hostMask = (~maskInt) >>> 0;
      // Validate contiguous subnet masks smaller than /31
      if (hostMask > 1 && ((hostMask + 1) & hostMask) === 0) {
        const hostBits = (octetsToUint32(octets) & hostMask) >>> 0;
        if (hostBits === 0 || hostBits === hostMask) return true;
      }
    }
  }

  return false;
}

export function isValidLanIpv4(ip: string, netmask?: string): boolean {
  return !isExcludedLanIpv4(ip, netmask);
}

export function lanInterfacePriority(ifaceName: string): number {
  const clean = ifaceName.trim();
  if (/^en0$/i.test(clean)) return 0;
  if (/^(wi-?fi|wlan\d*|wl[a-z0-9]+)$/i.test(clean)) return 0;
  if (/^en1$/i.test(clean)) return 1;
  if (/^(ethernet|以太网|本地连接|eth\d*|enp\d+[a-z0-9]*|eno\d+|ens\d+)$/i.test(clean)) return 1;
  if (/^en\d+$/i.test(clean)) return 2;
  return 3;
}

export function lanIpv4Priority(ip: string): number {
  const octets = parseIpv4Octets(ip);
  if (!octets || isExcludedLanIpv4(ip)) return 4;
  const [a, b] = octets;
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  return 3;
}

export interface SelectLanIpv4Options {
  readonly networkInterfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly defaultRouteIp?: string | null;
}

/**
 * Selects and ranks physical LAN IPv4 candidates suitable for mobile QR playtest.
 * Pure & deterministic so unit tests can inject synthetic NIC tables and route probes.
 */
export function selectLanIpv4Addresses(options: SelectLanIpv4Options = {}): string[] {
  let ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try {
    ifaces = options.networkInterfaces ?? os.networkInterfaces();
  } catch {
    ifaces = {};
  }

  const bestByIp = new Map<string, { ip: string; ifaceRank: number }>();
  const enumeratedIpv4 = new Set<string>();
  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    const virtual = isVirtualLanInterfaceName(ifaceName);
    const ifaceRank = lanInterfacePriority(ifaceName);
    for (const entry of entries ?? []) {
      if (!entry?.address) continue;
      const fam = String(entry.family);
      if (fam !== "IPv4" && fam !== "4") continue;
      const ip = entry.address.trim();
      enumeratedIpv4.add(ip);
      if (virtual || entry.internal || !isValidLanIpv4(ip, entry.netmask)) continue;
      const prev = bestByIp.get(ip);
      if (!prev || ifaceRank < prev.ifaceRank) {
        bestByIp.set(ip, { ip, ifaceRank });
      }
    }
  }

  const normalizedDefault = options.defaultRouteIp?.trim() || null;
  if (bestByIp.size === 0) {
    // Safe fallback ONLY when physical NIC enumeration yielded nothing AND the kernel
    // default route points to a valid private RFC 1918 unicast LAN address.
    if (normalizedDefault && !enumeratedIpv4.has(normalizedDefault) &&
      isValidLanIpv4(normalizedDefault) && isPrivateRfc1918Ipv4(normalizedDefault)) {
      return [normalizedDefault];
    }
    return [];
  }

  const matchedDefault = normalizedDefault && bestByIp.has(normalizedDefault) ? normalizedDefault : null;
  const ranked = [...bestByIp.values()];
  ranked.sort((a, b) => {
    const aDef = a.ip === matchedDefault ? 0 : 1;
    const bDef = b.ip === matchedDefault ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;

    const aPriv = isPrivateRfc1918Ipv4(a.ip) ? 0 : 1;
    const bPriv = isPrivateRfc1918Ipv4(b.ip) ? 0 : 1;
    if (aPriv !== bPriv) return aPriv - bPriv;

    if (a.ifaceRank !== b.ifaceRank) return a.ifaceRank - b.ifaceRank;

    const aIpRank = lanIpv4Priority(a.ip);
    const bIpRank = lanIpv4Priority(b.ip);
    if (aIpRank !== bIpRank) return aIpRank - bIpRank;

    return a.ip.localeCompare(b.ip);
  });

  return ranked.map((item) => item.ip);
}

/**
 * Performs a non-blocking UDP socket connect to query the OS routing table for
 * the local outbound IPv4 address without sending any network packets.
 */
export function probeDefaultRouteIpv4(timeoutMs = 150): Promise<string | null> {
  return new Promise((resolve) => {
    let socket: dgram.Socket | null = null;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (ip: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        try {
          socket.close();
        } catch {
          // Ignore close errors.
        }
        socket = null;
      }
      resolve(ip);
    };

    try {
      socket = dgram.createSocket("udp4");
      // Keep the deadline referenced until the promise settles, even in a CLI
      // whose only pending work is this probe. Absorb errors through socket close.
      timer = setTimeout(() => finish(null), Math.max(20, Math.min(1_000, timeoutMs || 150)));
      socket.on("error", () => finish(null));
      socket.unref();
      socket.once("connect", () => {
        try {
          const addr = socket?.address();
          const localIp = addr && typeof addr === "object" && typeof addr.address === "string"
            ? addr.address.trim()
            : null;
          finish(localIp && isValidLanIpv4(localIp) ? localIp : null);
        } catch {
          finish(null);
        }
      });
      socket.connect(53, "8.8.8.8");
    } catch {
      finish(null);
    }
  });
}

export function detectLanIpv4Addresses(): string[] {
  return selectLanIpv4Addresses();
}

export async function detectLanIpv4AddressesAsync(options?: { timeoutMs?: number }): Promise<string[]> {
  const defaultRouteIp = await probeDefaultRouteIpv4(options?.timeoutMs);
  return selectLanIpv4Addresses({ defaultRouteIp });
}
