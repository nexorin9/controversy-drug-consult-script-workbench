import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  apiKeyHook,
  computeHmacSignature,
  describeApiKeyContext,
  getDevAutoKey,
  resetApiKeyContext,
} from '@backend/middleware/api_key';

interface FakeHeaders {
  [key: string]: string | undefined;
}

function makeRequest(opts: {
  method?: string;
  url?: string;
  headers?: FakeHeaders;
  rawBody?: Buffer | string;
}) {
  const headers: FakeHeaders = { ...(opts.headers ?? {}) };
  const req = {
    method: opts.method ?? 'GET',
    url: opts.url ?? '/api/v1/cards',
    headers,
    rawBody: opts.rawBody,
  };
  const reply = {
    codeStatus: 200,
    body: undefined as unknown,
    code(s: number) {
      this.codeStatus = s;
      return this;
    },
    send(b: unknown) {
      this.body = b;
      return this;
    },
  };
  return { req, reply };
}

function signPayload(
  secret: string,
  method: string,
  path: string,
  bodyHash: string,
): { ts: string; nonce: string; sig: string } {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(8).toString('hex');
  const sig = computeHmacSignature(secret, { method, path, timestamp: ts, nonce, bodyHash });
  return { ts, nonce, sig };
}

describe('api_key HMAC middleware (task 44)', () => {
  const ORIGINAL_ENV = process.env.BFF_API_KEY;

  beforeEach(() => {
    resetApiKeyContext();
  });

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) {
      delete process.env.BFF_API_KEY;
    } else {
      process.env.BFF_API_KEY = ORIGINAL_ENV;
    }
    resetApiKeyContext();
  });

  describe('dev-bypass mode', () => {
    beforeEach(() => {
      delete process.env.BFF_API_KEY;
    });

    it('describes dev-bypass context and exposes auto key', () => {
      const ctx = describeApiKeyContext();
      expect(ctx.mode).toBe('dev-bypass');
      expect(ctx.devAutoKey).toMatch(/^[0-9a-f]{32}$/);
      expect(getDevAutoKey()).toBe(ctx.devAutoKey);
    });

    it('bypasses verification regardless of headers', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({});
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(200);
      expect(reply.body).toBeUndefined();
    });
  });

  describe('enforced mode (HMAC + simple key fallback)', () => {
    const SECRET = 'test-secret-value-32bytes_min!!';
    beforeEach(() => {
      process.env.BFF_API_KEY = SECRET;
      resetApiKeyContext();
    });

    it('rejects request with no credentials', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({});
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(401);
      expect((reply.body as { error: string }).error).toBe('unauthorized');
    });

    it('accepts valid HMAC signature for GET', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({ method: 'GET', url: '/api/v1/cards' });
      const { ts, nonce, sig } = signPayload(SECRET, 'GET', '/api/v1/cards', '');
      req.headers['x-signature'] = sig;
      req.headers['x-timestamp'] = ts;
      req.headers['x-nonce'] = nonce;
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(200);
    });

    it('rejects HMAC signature with tampered body', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({
        method: 'POST',
        url: '/api/v1/scripts/generate',
        rawBody: JSON.stringify({ drug_id: 'lecanemab' }),
      });
      // 中途篡改 body，但签名仍按原 body 算 → 应当拒绝
      (req as { rawBody: string }).rawBody = JSON.stringify({ drug_id: 'malicious' });
      const bodyHash = JSON.stringify({ drug_id: 'lecanemab' });
      const { ts, nonce, sig } = signPayload(SECRET, 'POST', '/api/v1/scripts/generate', bodyHash);
      req.headers['x-signature'] = sig;
      req.headers['x-timestamp'] = ts;
      req.headers['x-nonce'] = nonce;
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(401);
    });

    it('rejects HMAC signature with stale timestamp (>300s)', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({ method: 'GET', url: '/api/v1/cards' });
      const oldTs = String(Math.floor(Date.now() / 1000) - 600);
      const nonce = randomBytes(8).toString('hex');
      const sig = computeHmacSignature(SECRET, {
        method: 'GET',
        path: '/api/v1/cards',
        timestamp: oldTs,
        nonce,
        bodyHash: '',
      });
      req.headers['x-signature'] = sig;
      req.headers['x-timestamp'] = oldTs;
      req.headers['x-nonce'] = nonce;
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(401);
    });

    it('accepts plain X-API-Key as backward-compatible fallback', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({});
      req.headers['x-api-key'] = SECRET;
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(200);
    });

    it('rejects wrong X-API-Key', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({});
      req.headers['x-api-key'] = 'definitely-wrong-key';
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(401);
    });

    it('rejects tampered HMAC signature', async () => {
      const hook = apiKeyHook();
      const { req, reply } = makeRequest({ method: 'GET', url: '/api/v1/cards' });
      const { ts, nonce } = signPayload(SECRET, 'GET', '/api/v1/cards', '');
      req.headers['x-signature'] = 'a'.repeat(64);
      req.headers['x-timestamp'] = ts;
      req.headers['x-nonce'] = nonce;
      await hook(req as never, reply as never);
      expect(reply.codeStatus).toBe(401);
    });
  });
});