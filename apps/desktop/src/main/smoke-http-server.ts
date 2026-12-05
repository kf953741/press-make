import { once } from "node:events";
import type { Server } from "node:http";

export async function listenSmokeHttpServer(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Smoke HTTP fixture did not bind a loopback port");
  }
  return address.port;
}

export function closeSmokeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error: NodeJS.ErrnoException | undefined) => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
    // Stop accepting new connections first, then drop active requests that survived
    // the window's destruction. server.close() only reaps idle HTTP connections.
    server.closeAllConnections();
  });
}
