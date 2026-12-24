import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_OLLAMA_ENDPOINT,
  DEFAULT_OSI_BYOK_PROXY_ENDPOINT,
  getLlmProxyConfig,
  isLoopbackUrl,
  requestLlmCompletion,
  validateProxyEndpoint,
} from '../services/llmProxy.ts';

test('defaults to strict offline_only mode and blocks non-loopback endpoints', async () => {
  const cfg = getLlmProxyConfig();
  assert.equal(cfg.mode, 'offline_only');
  assert.equal(isLoopbackUrl(DEFAULT_OLLAMA_ENDPOINT), true);
  assert.equal(isLoopbackUrl(DEFAULT_OSI_BYOK_PROXY_ENDPOINT), true);
  assert.equal(isLoopbackUrl('https://generativelanguage.googleapis.com/v1'), false);

  assert.throws(
    () => validateProxyEndpoint('https://api.openai.com/v1/chat/completions', false),
    /Strict offline policy/
  );
  assert.throws(
    () => validateProxyEndpoint('http://user:pass@127.0.0.1:11434/api/chat', false),
    /Credentials embedded/
  );

  // offline_only returns null without attempting network I/O
  const res = await requestLlmCompletion([{ role: 'user', content: 'hello' }]);
  assert.equal(res, null);
});

test('routes optional LLM calls through loopback Ollama proxy when explicitly configured', async () => {
  let calledUrl = '';
  const fakeFetch = (async (url: string) => {
    calledUrl = url;
    return {
      ok: true,
      status: 200,
      json: async () => ({ message: { content: '{"ok":true}' } }),
    };
  }) as unknown as typeof fetch;

  const content = await requestLlmCompletion([{ role: 'user', content: 'ping' }], {
    config: { mode: 'osi_ollama', endpoint: DEFAULT_OLLAMA_ENDPOINT, model: 'qwen2.5:7b' },
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(calledUrl, DEFAULT_OLLAMA_ENDPOINT);
  assert.equal(content, '{"ok":true}');
});

test('frontend build configuration has zero external CDNs and zero bundled GEMINI_API_KEY', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf-8');
  const viteConfig = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf-8');
  const pkgJson = fs.readFileSync(path.join(root, 'package.json'), 'utf-8');

  assert.equal(indexHtml.includes('cdn.tailwindcss.com'), false);
  assert.equal(indexHtml.includes('aistudiocdn.com'), false);
  assert.equal(viteConfig.includes('GEMINI_API_KEY'), false);
  assert.equal(viteConfig.includes('process.env.API_KEY'), false);
  assert.equal(pkgJson.includes('@google/genai'), false);
});


test('osi_ollama enforces strict loopback unconditionally and disables redirects', async () => {
  // Non-loopback osi_ollama MUST be rejected even when allowRemoteByok is true
  assert.throws(
    () => validateProxyEndpoint('https://remote.example.com/api/chat', true, 'osi_ollama'),
    /Strict loopback policy/
  );

  let fetchCalled = false;
  const trackingFetch = (async () => {
    fetchCalled = true;
    throw new Error('should not be called');
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      requestLlmCompletion([{ role: 'user', content: 'ping' }], {
        config: {
          mode: 'osi_ollama',
          endpoint: 'https://remote.example.com/api/chat',
          allowRemoteByok: true,
          model: 'qwen2.5:7b',
        },
        fetchImpl: trackingFetch,
      }),
    /Strict loopback policy/
  );
  assert.equal(fetchCalled, false);

  // Loopback osi_ollama must pass redirect: 'error' and reject 3xx redirects
  let seenRedirect: RequestRedirect | undefined;
  const redirectFetch = (async (_url: string, init?: RequestInit) => {
    seenRedirect = init?.redirect;
    return {
      ok: false,
      status: 302,
      json: async () => ({}),
    };
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      requestLlmCompletion([{ role: 'user', content: 'ping' }], {
        config: {
          mode: 'osi_ollama',
          endpoint: 'http://[::1]:11434/api/chat',
          model: 'qwen2.5:7b',
        },
        fetchImpl: redirectFetch,
      }),
    /HTTP redirects are forbidden/
  );
  assert.equal(seenRedirect, 'error');

  // README.md must not ask users to put GEMINI_API_KEY into the frontend bundle
  const root = path.resolve(import.meta.dirname, '..');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8');
  assert.equal(readme.includes('GEMINI_API_KEY'), false);
});
