import { afterEach, describe, expect, it } from 'vitest';
import {
  createMockOllamaServer,
  type MockOllamaServer,
} from '../../scripts/mock_ollama';

const requestBody = {
  model: 'qwen2.5:7b',
  prompt: '请按五段结构生成带来源的沟通草稿。',
  stream: false,
};

async function generate(mock: MockOllamaServer, testCase: string) {
  return fetch(`${mock.url}/api/generate?case=${testCase}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
  });
}

describe('mock Ollama fixture server', () => {
  let mock: MockOllamaServer | undefined;

  afterEach(async () => {
    if (mock?.server.listening) {
      await mock.close();
    }
    mock = undefined;
  });

  it('starts on an available port and serves a normal five-section response', async () => {
    mock = await createMockOllamaServer();

    expect(mock.server.listening).toBe(true);
    const response = await generate(mock, 'normal');
    const body = (await response.json()) as { model: string; response: string; done: boolean };

    expect(response.status).toBe(200);
    expect(body.model).toBe('qwen2.5:7b-mock');
    expect(body.done).toBe(true);
    expect(body.response.match(/\|###(?:OPENING|MECHANISM|COVERAGE|MONITORING|CLOSING)###\|/g)).toHaveLength(5);
    expect(body.response.match(/\[source=[a-z_]+\]/g)).toHaveLength(5);
  });

  it('returns missing sources once and a complete response on retry', async () => {
    mock = await createMockOllamaServer();

    const first = (await (await generate(mock, 'missing-source')).json()) as { response: string };
    const second = (await (await generate(mock, 'missing-source')).json()) as { response: string };

    expect(first.response.match(/\[source=[a-z_]+\]/g)).toHaveLength(3);
    expect(second.response.match(/\[source=[a-z_]+\]/g)).toHaveLength(5);

    mock.reset();
    const resetFirst = (await (await generate(mock, 'missing-source')).json()) as {
      response: string;
    };
    expect(resetFirst.response.match(/\[source=[a-z_]+\]/g)).toHaveLength(3);
  });

  it('keeps omitting sources for the retry-fail preset', async () => {
    mock = await createMockOllamaServer();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await generate(mock, 'retry-fail');
      const body = (await response.json()) as { response: string };
      expect(response.status).toBe(200);
      expect(body.response.match(/\[source=[a-z_]+\]/g)).toHaveLength(3);
    }
  });

  it('returns an Ollama-style 503 for the fallback preset and closes cleanly', async () => {
    mock = await createMockOllamaServer();

    const response = await generate(mock, 'fallback');
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: 'mock Ollama unavailable' });

    await mock.close();
    expect(mock.server.listening).toBe(false);
  });
});
