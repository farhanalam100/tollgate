// OpenAI-compatible model adapter. It deliberately makes one attempt per idempotency intent.
import { Rejected } from "./firewall.ts";
import type { Model } from "./gateway.ts";

export interface ModelConfig {
  apiKey: string;
  baseUrl: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

function endpoint(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error("MODEL_BASE_URL must be a valid URL"); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new Error("MODEL_BASE_URL must use HTTPS (HTTP is allowed for loopback tests)");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("MODEL_BASE_URL must not contain credentials, query parameters, or a fragment");
  while (url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
  url.pathname += "/chat/completions";
  return url.toString();
}

export function openAiModel(config: ModelConfig): Model {
  const { apiKey, reasoningEffort } = config;
  const timeoutMs = config.timeoutMs ?? 25_000;
  if (!apiKey || apiKey.length > 4096 || /[\\r\\n]/.test(apiKey))
    throw new Error("model API key is required and must be a valid header value");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    throw new Error("model timeout must be an integer from 1 to 300000 ms");
  const url = endpoint(config.baseUrl);
  const fetcher = config.fetcher ?? fetch;

  return async (model, messages, maxTokens) => {
    const res = await fetcher(url, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens,
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }) }),
      // A timeout is an unknown outcome: the provider may have received and billed the call.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const message = `model API returned ${res.status}: ${detail}`;
      // Only explicit request refusals are known not to have generated billable output.
      if ([400, 401, 403, 404, 429].includes(res.status)) throw new Rejected(message);
      throw new Error(message);
    }

    let out: unknown;
    try { out = await res.json(); }
    catch { throw new Error("model API returned invalid JSON; billing outcome is unknown"); }
    const data = out as any;
    const input = data?.usage?.prompt_tokens;
    const total = data?.usage?.total_tokens;
    const content = data?.choices?.[0]?.message?.content;
    if (!Number.isSafeInteger(input) || input < 0 ||
        !Number.isSafeInteger(total) || total < input ||
        !Number.isSafeInteger(total - input) || typeof content !== "string") {
      throw new Error("model API returned invalid content or token usage");
    }
    return { text: content, inputTokens: input, outputTokens: total - input };
  };
}
