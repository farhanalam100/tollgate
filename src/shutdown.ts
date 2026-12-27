import type { Server } from "node:http";

/**
 * Stop accepting connections and let active requests finish. If the deadline
 * expires, destroy remaining HTTP connections; unfinished spends stay in the
 * database for the normal recovery path.
 */
export function closeServer(server: Server, timeoutMs = 10_000): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("shutdown timeout must be non-negative");
  if (!server.listening) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => server.closeAllConnections(), timeoutMs);
    timer.unref();
    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}
