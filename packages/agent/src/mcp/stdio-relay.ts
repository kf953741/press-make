import readline from "node:readline";

const mcpUrl = process.env.PRESSMAKE_MCP_URL;
const mcpToken = process.env.PRESSMAKE_MCP_TOKEN;

if (!mcpUrl || !mcpToken) {
  process.stderr.write("pressmake stdio MCP relay requires PRESSMAKE_MCP_URL and PRESSMAKE_MCP_TOKEN\n");
  process.exit(1);
}

try {
  const parsedUrl = new URL(mcpUrl);
  const host = parsedUrl.hostname.toLowerCase();
  if (
    parsedUrl.protocol !== "http:" ||
    (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]")
  ) {
    process.stderr.write("pressmake stdio MCP relay refuses non-loopback PRESSMAKE_MCP_URL\n");
    process.exit(1);
  }
} catch {
  process.stderr.write("pressmake stdio MCP relay received invalid PRESSMAKE_MCP_URL\n");
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const inFlight = new Set<Promise<void>>();
let stdoutBroken = false;

process.stdout.on("error", () => {
  stdoutBroken = true;
  process.exit(0);
});

function writeStdoutLine(line: string): void {
  if (stdoutBroken || process.stdout.destroyed) return;
  try {
    process.stdout.write(`${line}\n`);
  } catch {
    stdoutBroken = true;
  }
}

function writeRpcError(id: unknown, code: number, message: string): void {
  if (id === undefined || id === null) return;
  writeStdoutLine(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

async function forwardLine(line: string): Promise<void> {
  let payload: unknown;
  try {
    payload = JSON.parse(line);
  } catch {
    return;
  }
  const hasId =
    Boolean(payload) &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.hasOwn(payload as Record<string, unknown>, "id") &&
    (payload as Record<string, unknown>).id !== undefined;
  const reqId = hasId ? (payload as Record<string, unknown>).id : undefined;

  try {
    const res = await fetch(mcpUrl!, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8 * 60_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mcpToken!}`,
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 202 || !hasId) {
      return;
    }
    const text = await res.text();
    if (!res.ok) {
      writeRpcError(reqId, -32603, text.slice(0, 400) || `MCP HTTP ${res.status}`);
      return;
    }
    if (!text.trim()) return;
    const parsed = JSON.parse(text) as unknown;
    writeStdoutLine(JSON.stringify(parsed));
  } catch {
    writeRpcError(reqId, -32603, "MCP relay request failed");
  }
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const task = forwardLine(trimmed).finally(() => {
    inFlight.delete(task);
  });
  inFlight.add(task);
});

rl.on("close", () => {
  void Promise.allSettled([...inFlight]).then(() => process.exit(0));
});
