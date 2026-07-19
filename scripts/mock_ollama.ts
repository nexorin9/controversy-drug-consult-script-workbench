import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

export type MockOllamaCase = 'normal' | 'missing-source' | 'retry-fail' | 'fallback';

export interface MockOllamaServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
  reset: () => void;
}

const completeResponse = [
  '|###OPENING###|',
  '这份说明用于协助您和医生核对公开事实，不替代医生判断。[source=indication]',
  '|###MECHANISM###|',
  '药物机制信息以当前事实卡记录为准。[source=mechanism]',
  '|###COVERAGE###|',
  '报销条件需要结合事实卡和本地经办要求人工确认。[source=cms_status]',
  '|###MONITORING###|',
  '监测安排请由医生依据公开标签与实际情况共同确认。[source=mri_monitoring]',
  '|###CLOSING###|',
  '您可以逐项询问获益、不良反应和替代方案。[source=alternative_drug]',
].join('\n');

const missingSourceResponse = [
  '|###OPENING###|',
  '这份说明用于协助核对公开事实。[source=indication]',
  '|###MECHANISM###|',
  '药物机制信息以当前事实卡记录为准。',
  '|###COVERAGE###|',
  '报销条件需要人工确认。[source=cms_status]',
  '|###MONITORING###|',
  '监测安排需要共同确认。',
  '|###CLOSING###|',
  '您可以继续询问替代方案。[source=alternative_drug]',
].join('\n');

export function buildMockResponse(testCase: MockOllamaCase, attempt: number) {
  if (testCase === 'fallback') {
    return {
      status: 503,
      body: { error: 'mock Ollama unavailable' },
    };
  }

  const shouldOmitSources =
    testCase === 'retry-fail' || (testCase === 'missing-source' && attempt === 1);

  return {
    status: 200,
    body: {
      model: 'qwen2.5:7b-mock',
      created_at: '2026-01-01T00:00:00.000Z',
      response: shouldOmitSources ? missingSourceResponse : completeResponse,
      done: true,
      done_reason: 'stop',
      context: [],
      total_duration: 1_000_000,
      load_duration: 100_000,
      prompt_eval_count: 128,
      eval_count: 96,
    },
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function parseCase(value: string | null): MockOllamaCase | undefined {
  if (
    value === 'normal' ||
    value === 'missing-source' ||
    value === 'retry-fail' ||
    value === 'fallback'
  ) {
    return value;
  }
  return undefined;
}

export async function createMockOllamaServer(port = 0): Promise<MockOllamaServer> {
  const attempts = new Map<MockOllamaCase, number>();

  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');

    if (request.method !== 'POST' || requestUrl.pathname !== '/api/generate') {
      sendJson(response, 404, { error: 'not_found' });
      return;
    }

    const testCase = parseCase(requestUrl.searchParams.get('case'));
    if (!testCase) {
      sendJson(response, 400, {
        error: 'invalid_case',
        allowed: ['normal', 'missing-source', 'retry-fail', 'fallback'],
      });
      return;
    }

    try {
      const rawBody = await readBody(request);
      const body = JSON.parse(rawBody) as { model?: unknown; prompt?: unknown; stream?: unknown };
      if (
        typeof body.model !== 'string' ||
        typeof body.prompt !== 'string' ||
        body.stream !== false
      ) {
        sendJson(response, 400, { error: 'invalid_ollama_request' });
        return;
      }
    } catch {
      sendJson(response, 400, { error: 'invalid_json' });
      return;
    }

    const attempt = (attempts.get(testCase) ?? 0) + 1;
    attempts.set(testCase, attempt);
    const mock = buildMockResponse(testCase, attempt);
    sendJson(response, mock.status, mock.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Mock Ollama failed to acquire a TCP port');
  }

  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
    reset: () => attempts.clear(),
  };
}

async function main(): Promise<void> {
  const port = Number.parseInt(process.env.MOCK_OLLAMA_PORT ?? '11434', 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('MOCK_OLLAMA_PORT must be an integer between 1 and 65535');
  }

  const mock = await createMockOllamaServer(port);
  process.stdout.write(`Mock Ollama listening at ${mock.url}\n`);

  const shutdown = async () => {
    await mock.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
