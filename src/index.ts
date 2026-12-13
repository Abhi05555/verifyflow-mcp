#!/usr/bin/env node
// stdio entry point. stdout carries only MCP messages; diagnostics go to stderr.
// The API key is never written anywhere.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ConfigError, loadConfig } from './config.js';
import { redactSecrets } from './redact.js';
import { createServer, createShared, SERVER_VERSION } from './server.js';

let config;
try {
  config = loadConfig();
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`verifyflow-mcp: ${e.message}`);
    process.exit(1);
  }
  throw e;
}

if (!config.apiKey) {
  console.error('verifyflow-mcp: VERIFYFLOW_API_KEY is not set; verify_email and verify_emails will fail. check_domain works without a key.');
}

const shared = createShared({ config });
serveStdio(() => createServer(shared), {
  onerror: (err) => console.error(`verifyflow-mcp: ${redactSecrets(String(err?.message ?? err))}`),
});
console.error(`verifyflow-mcp ${SERVER_VERSION} ready on stdio (${new URL(config.apiUrl).host})`);
