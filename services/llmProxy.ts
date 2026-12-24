/**
 * OSI Loopback Ollama / BYOK Proxy client for ProtoSense.
 *
 * Security & privacy contract:
 * - Zero API keys are bundled in client artifacts.
 * - Strict offline safe by default: only loopback endpoints (127.0.0.1 / localhost / [::1])
 *   are allowed. `osi_ollama` ALWAYS enforces strict loopback unconditionally (never allows
 *   `allowRemoteByok` to redirect Ollama off-host) and disables HTTP redirects (`redirect: 'error'`).
 */

export type LlmProviderMode = 'offline_only' | 'osi_ollama' | 'osi_byok_proxy';

export interface LlmProxyConfig {
  mode: LlmProviderMode;
  endpoint: string;
  model: string;
  allowRemoteByok?: boolean;
  timeoutMs?: number;
}

export const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434/api/chat';
export const DEFAULT_OSI_BYOK_PROXY_ENDPOINT = 'http://127.0.0.1:47871/v1/chat/completions';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

export function validateProxyEndpoint(
  endpoint: string,
  allowRemoteByok = false,
  mode?: LlmProviderMode
): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid LLM proxy endpoint URL: ${endpoint}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported LLM proxy protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials embedded in LLM proxy URLs are forbidden.');
  }
  const effectiveAllowRemote = mode === 'osi_ollama' ? false : Boolean(allowRemoteByok);
  if (!effectiveAllowRemote && !isLoopbackUrl(endpoint)) {
    throw new Error(
      mode === 'osi_ollama'
        ? `Strict loopback policy blocks non-loopback osi_ollama endpoint "${endpoint}". Only 127.0.0.1, localhost, or [::1] is permitted for osi_ollama.`
        : `Strict offline policy blocks non-loopback LLM endpoint "${endpoint}". Use loopback Ollama (127.0.0.1:11434) or OSI local BYOK proxy (127.0.0.1:47871).`
    );
  }
  return parsed;
}

export function getLlmProxyConfig(): LlmProxyConfig {
  const g = globalThis as unknown as {
    __OSI_LLM_CONFIG__?: Partial<LlmProxyConfig>;
    localStorage?: { getItem(k: string): string | null };
  };
  let stored: Partial<LlmProxyConfig> = {};
  try {
    const raw = g.localStorage?.getItem('osi_protosense_llm_config');
    if (raw) {
      stored = JSON.parse(raw) as Partial<LlmProxyConfig>;
    }
  } catch {
    stored = {};
  }
  const runtimeOverride = g.__OSI_LLM_CONFIG__ ?? {};
  const mode: LlmProviderMode = runtimeOverride.mode ?? stored.mode ?? 'offline_only';
  const defaultEndpoint =
    mode === 'osi_byok_proxy' ? DEFAULT_OSI_BYOK_PROXY_ENDPOINT : DEFAULT_OLLAMA_ENDPOINT;
  return {
    mode,
    endpoint: runtimeOverride.endpoint ?? stored.endpoint ?? defaultEndpoint,
    model: runtimeOverride.model ?? stored.model ?? 'qwen2.5:7b-instruct',
    allowRemoteByok:
      mode === 'osi_ollama'
        ? false
        : (runtimeOverride.allowRemoteByok ?? stored.allowRemoteByok ?? false),
    timeoutMs: runtimeOverride.timeoutMs ?? stored.timeoutMs ?? 15_000,
  };
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export async function requestLlmCompletion(
  messages: ChatTurn[],
  options?: {
    config?: Partial<LlmProxyConfig>;
    jsonMode?: boolean;
    fetchImpl?: typeof fetch;
  }
): Promise<string | null> {
  const base = getLlmProxyConfig();
  const cfg: LlmProxyConfig = { ...base, ...(options?.config ?? {}) };
  if (cfg.mode === 'offline_only') {
    return null;
  }

  // osi_ollama MUST stay strictly loopback regardless of allowRemoteByok.
  const allowRemote = cfg.mode === 'osi_byok_proxy' && Boolean(cfg.allowRemoteByok);
  const parsed = validateProxyEndpoint(cfg.endpoint, allowRemote, cfg.mode);
  const fetcher = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 15_000);
  try {
    const isOllama = cfg.mode === 'osi_ollama' || parsed.pathname.includes('/api/chat');
    const body = isOllama
      ? {
          model: cfg.model,
          messages,
          stream: false,
          ...(options?.jsonMode ? { format: 'json' } : {}),
          options: { temperature: 0.1 },
        }
      : {
          model: cfg.model,
          messages,
          temperature: 0.1,
          ...(options?.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        };

    const res = await fetcher(parsed.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('HTTP redirects are forbidden for OSI LLM proxy requests.');
    }
    if (!res.ok) {
      throw new Error(`OSI LLM proxy returned HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      message?: { content?: string };
      choices?: Array<{ message?: { content?: string } }>;
    };
    return payload.message?.content ?? payload.choices?.[0]?.message?.content ?? null;
  } finally {
    clearTimeout(timer);
  }
}
