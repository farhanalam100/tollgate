export type LogLevel = "info" | "warn" | "error";

/** Emit structured operational events. Never pass API keys or request content here. */
export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const record = { timestamp: new Date().toISOString(), level, event, ...fields };
  const line = JSON.stringify(record);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function errorType(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
