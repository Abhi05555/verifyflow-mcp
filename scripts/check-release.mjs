// Release gate, run in CI and before `npm publish`. Offline; no secrets needed.
// 1. package.json and server.json agree (name, version, npm identifier).
// 2. The npm tarball contains only the expected files.
// 3. No credentials or non-documentation IP addresses anywhere in the repository files.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const problems = [];
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const srv = JSON.parse(readFileSync(path.join(root, 'server.json'), 'utf8'));

// 1. Metadata consistency
const npmPkg = (srv.packages || []).find((p) => p.registryType === 'npm');
if (pkg.mcpName !== srv.name) problems.push(`mcpName (${pkg.mcpName}) != server.json name (${srv.name})`);
if (srv.version !== pkg.version) problems.push(`server.json version ${srv.version} != package.json ${pkg.version}`);
if (!npmPkg) problems.push('server.json has no npm package entry');
else {
  if (npmPkg.identifier !== pkg.name) problems.push(`server.json identifier ${npmPkg.identifier} != package name ${pkg.name}`);
  if (npmPkg.version !== pkg.version) problems.push(`server.json package version ${npmPkg.version} != ${pkg.version}`);
  if (!npmPkg.environmentVariables?.some((e) => e.name === 'VERIFYFLOW_API_KEY' && e.isSecret === true)) problems.push('VERIFYFLOW_API_KEY must be declared isSecret');
}
if (typeof srv.description !== 'string' || srv.description.length > 100) problems.push('server.json description must be <= 100 characters');
if (pkg.private) problems.push('package.json must not be private for release');
if (pkg.license !== 'MIT') problems.push('license must be MIT');

// 2. Tarball contents
const packJson = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }));
// npm returns an array (older versions) or an object keyed by package name (newer).
const packed = Array.isArray(packJson) ? packJson : Object.values(packJson);
const allowed = /^(package\.json|README\.md|LICENSE|CHANGELOG\.md|dist\/[a-z]+\.js)$/;
for (const f of packed[0].files) if (!allowed.test(f.path)) problems.push(`unexpected file in npm package: ${f.path}`);
for (const must of ['dist/index.js', 'LICENSE', 'README.md']) if (!packed[0].files.some((f) => f.path === must)) problems.push(`missing from npm package: ${must}`);

// 3. Content scan
const SKIP_DIRS = new Set(['node_modules', '.git']);
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p); else files.push(p);
  }
})(root);
const TEST_KEY = 'vf_live_' + 'A'.repeat(43);
const SECRET_PATTERNS = [
  [/vf_live_[A-Za-z0-9_-]{43}/g, (m) => m !== TEST_KEY, 'VerifyFlow API key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, () => true, 'private key'],
  [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/g, () => true, 'GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/g, () => true, 'AWS access key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, () => true, 'Anthropic key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, () => true, 'Google API key'],
  [/\brzp_(?:live|test)_[A-Za-z0-9]{10,}/g, () => true, 'Razorpay key'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, () => true, 'Slack token'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, () => true, 'npm token'],
];
// Only documentation (RFC 5737) and loopback/unspecified IPv4 literals may appear.
const DOC_IP = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$|^127\.0\.0\.1$|^0\.0\.0\.0$/;
const IPV4 = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\d.])/g;
const TEXT_EXT = /\.(?:ts|js|mjs|cjs|json|md|yml|yaml|txt)$|^LICENSE$|^\.gitignore$/;
for (const f of files) {
  const rel = path.relative(root, f);
  if (!TEXT_EXT.test(path.basename(f))) { problems.push(`unexpected non-text file: ${rel}`); continue; }
  if (rel === 'package-lock.json') continue; // registry metadata only (integrity hashes)
  const text = readFileSync(f, 'utf8');
  for (const [re, bad, label] of SECRET_PATTERNS) for (const m of text.match(re) ?? []) if (bad(m)) problems.push(`${label} in ${rel}`);
  for (const ip of text.match(IPV4) ?? []) if (!DOC_IP.test(ip)) problems.push(`non-documentation IP ${ip} in ${rel}`);
}

if (problems.length) {
  console.error(`Release check FAILED (${problems.length}):\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`Release check passed: metadata consistent, ${packed[0].files.length} files in package, ${files.length} repository files scanned.`);
