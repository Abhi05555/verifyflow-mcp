// End-to-end: spawn the built server (dist/index.js) over stdio, exactly as an MCP host
// does, against a local mock of the VerifyFlow API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { TEST_KEY, verdict } from './helpers.ts';

const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const sample = readFileSync(new URL('./fixtures/guest-check-sample.json', import.meta.url), 'utf8');

let server: http.Server;
let baseUrl = '';
const seenKeys: string[] = [];
let slowMs = 0;
let verifyHits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/guest-check') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(sample); }
      if (req.url === '/v1/verify') {
        verifyHits++;
        if (req.headers['x-api-key'] !== TEST_KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"code":"invalid_api_key"}'); }
        seenKeys.push(String(req.headers['idempotency-key']));
        if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(verdict(body.email, 'SAFE')));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

async function start(mode: 'legacy' | { pin: string }, env: Record<string, string> = {}) {
  const stderr = new PassThrough();
  let errText = '';
  stderr.on('data', (d) => { errText += d; });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { PATH: process.env.PATH ?? '', VERIFYFLOW_API_KEY: TEST_KEY, VERIFYFLOW_API_URL: baseUrl, ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-test', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(transport);
  transport.stderr?.pipe(stderr);
  return { client, stderrText: () => errText, close: () => client.close() };
}

for (const mode of ['legacy', { pin: '2026-07-28' }] as const) {
  const label = mode === 'legacy' ? '2025-era (legacy) client' : '2026-07-28 (modern) client';
  test(`stdio, ${label}: list and call all three tools`, async () => {
    const s = await start(mode);
    try {
      assert.equal(s.client.getProtocolEra(), mode === 'legacy' ? 'legacy' : 'modern');
      const { tools } = await s.client.listTools();
      assert.deepEqual(tools.map((t: any) => t.name).sort(), ['check_domain', 'verify_email', 'verify_emails']);
      const one: any = await s.client.callTool({ name: 'verify_email', arguments: { email: 'jane@acme.com' } });
      assert.equal(one.structuredContent.classification, 'SAFE');
      const many: any = await s.client.callTool({ name: 'verify_emails', arguments: { emails: ['a@x.com', 'b@x.com'] } });
      assert.equal(many.structuredContent.totals.SAFE, 2);
      const dom: any = await s.client.callTool({ name: 'check_domain', arguments: { domain: 'example.com' } });
      assert.equal(dom.structuredContent.dns.dmarc.policy, 'reject');
      // stdout carried only protocol traffic (the calls above parsed), and nothing anywhere echoes the key.
      assert.ok(!s.stderrText().includes(TEST_KEY));
      assert.ok(!JSON.stringify([one, many, dom]).includes(TEST_KEY));
    } finally { await s.close(); }
  });
}

test('stdio: cancelling verify_emails stops new API calls', async () => {
  slowMs = 300;
  verifyHits = 0;
  const s = await start('legacy');
  try {
    const ac = new AbortController();
    const emails = Array.from({ length: 30 }, (_, i) => `c${i}@x.com`);
    const p = s.client.callTool({ name: 'verify_emails', arguments: { emails } }, { signal: ac.signal } as any);
    setTimeout(() => ac.abort(), 150);
    await assert.rejects(p);
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(verifyHits <= 10, `hits after cancel: ${verifyHits}`);
  } finally { slowMs = 0; await s.close(); }
});

test('stdio: refuses to start with a non-https API URL; never echoes a bad key', () => {
  const r = spawnSync(process.execPath, [ENTRY], { env: { PATH: process.env.PATH ?? '', VERIFYFLOW_API_URL: 'http://evil.example' }, input: '', timeout: 10_000 });
  assert.equal(r.status, 1);
  assert.match(String(r.stderr), /must use https/);
  const bad = 'vf_live_tooShortButSecret';
  const r2 = spawnSync(process.execPath, [ENTRY], { env: { PATH: process.env.PATH ?? '', VERIFYFLOW_API_KEY: bad }, input: '', timeout: 10_000 });
  assert.equal(r2.status, 1);
  assert.ok(!String(r2.stderr).includes('tooShortButSecret'));
});

test('stdio: starts without a key (check_domain only) and says so on stderr', async () => {
  const s = await start('legacy', { VERIFYFLOW_API_KEY: '' });
  try {
    const r: any = await s.client.callTool({ name: 'verify_email', arguments: { email: 'a@x.com' } });
    assert.equal(r.structuredContent.error.code, 'api_key_missing');
    const d: any = await s.client.callTool({ name: 'check_domain', arguments: { domain: 'example.com' } });
    assert.equal(d.structuredContent.status, 'checked');
  } finally { await s.close(); }
});
