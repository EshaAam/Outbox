import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import { pinoHttp } from 'pino-http';
import { afterEach, describe, expect, it } from 'vitest';

import { createHttpLoggerOptions } from './logging.js';

const SECRETS = {
  authorization: 'Bearer obx_sk_AUTHSECRET',
  'proxy-authorization': 'Basic PROXYSECRET',
  cookie: 'session=COOKIESECRET',
  'x-api-key': 'APIKEYSECRET',
  'webhook-signature': 'v1,SIGNATURESECRET',
};
const SET_COOKIE_SECRET = 'session=SETCOOKIESECRET';

let server: Server | undefined;

afterEach(async () => {
  const current = server;
  server = undefined;
  if (current) {
    await new Promise<void>((resolve) => {
      current.close(() => {
        resolve();
      });
    });
  }
});

/** Sends one real HTTP request through pino-http and returns the raw log output. */
async function logOneRequest(): Promise<string> {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = pinoHttp(createHttpLoggerOptions({ logLevel: 'info' }), sink);

  server = createServer((req, res) => {
    logger(req, res);
    res.setHeader('set-cookie', SET_COOKIE_SECRET);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const response = await fetch(`http://127.0.0.1:${String(port)}/v1/anything`, {
    headers: { ...SECRETS, 'x-request-source': 'kept-visible' },
  });
  await response.text();
  // pino-http writes the line on the response 'finish' event; let it flush.
  await new Promise((resolve) => setImmediate(resolve));
  return lines.join('');
}

describe('HTTP logger redaction', () => {
  it('never writes credential headers to the log', async () => {
    const output = await logOneRequest();

    for (const value of [...Object.values(SECRETS), SET_COOKIE_SECRET]) {
      expect(output).not.toContain(value);
    }
  });

  it('replaces them with a marker and keeps ordinary headers', async () => {
    const entry = JSON.parse(await logOneRequest()) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };

    for (const header of Object.keys(SECRETS)) {
      expect(entry.req.headers[header]).toBe('[REDACTED]');
    }
    expect(entry.res.headers['set-cookie']).toBe('[REDACTED]');
    expect(entry.req.headers['x-request-source']).toBe('kept-visible');
  });
});
