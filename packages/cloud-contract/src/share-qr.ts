import { encode } from "uqr";

export function canonicalizeCloudQrUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("QR playUrl must be a valid URL without control characters");
  }

  const url = new URL(trimmed);
  if (url.username || url.password) {
    throw new Error("QR playUrl must not contain credentials");
  }
  const localhost = url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && (url.protocol !== "http:" || !localhost)) {
    throw new Error("QR playUrl must use https://");
  }
  return url.toString();
}

/** Uses the same QR encoder in Desktop and Workbench, with a four-module quiet zone. */
export function renderCloudShareQrSvg(rawUrl: string): string {
  const canonicalUrl = canonicalizeCloudQrUrl(rawUrl);
  const { size, data } = encode(canonicalUrl, { ecc: "M", border: 4 });
  const paths: string[] = [];
  for (const [y, row] of data.entries()) {
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x++;
        continue;
      }
      const start = x;
      while (row[x]) x++;
      const width = x - start;
      paths.push(`M${start},${y}h${width}v1h-${width}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${paths.join("")}" fill="#000000"/></svg>`;
}
