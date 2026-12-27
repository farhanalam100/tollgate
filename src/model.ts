// Calls a real model through an OpenAI-style API (Gemini by default).
import { Rejected } from "./firewall.ts";
import type { Model } from "./gateway.ts";

export interface ModelConfig { apiKey: string; baseUrl: string; reasoningEffort?: string }

export function openAiModel({ apiKey, baseUrl, reasoningEffort }: ModelConfig): Model {
  return async (model, messages, maxTokens) => {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens,
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }) }),
      // Must stay shorter than the recovery delay, or recovery could race a live call.
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const message = `model API returned ${res.status}: ${detail}`;
      // These mean the request was refused and nothing was generated.
      if ([400, 401, 403, 404, 429].includes(res.status)) throw new Rejected(message);
      throw new Error(message); // unknown outcome: the hold stays
    }
    const out: any = await res.json();
    const input = out?.usage?.prompt_tokens;
    const total = out?.usage?.total_tokens;
    const content = out?.choices?.[0]?.message?.content;
    if (!Number.isSafeInteger(input) || input < 0 ||
        !Number.isSafeInteger(total) || total < input ||
        typeof content !== "string") {
      // The provider may already have billed us. Treat malformed usage as unknown,
      // so Firewall keeps the reservation for conservative recovery.
      throw new Error("model API returned invalid content or token usage");
    }
    return {
      text: content,
      inputTokens: input,
      outputTokens: total - input, // includes thinking tokens, which are billed too
    };
  };
}
