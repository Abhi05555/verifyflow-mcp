// Defence in depth. The VerifyFlow API already removes the addresses of its own
// verification infrastructure from results; this layer repeats that rule on everything
// a verification returns, so such an address can never reach an MCP client through
// this server.

const PROBE_IP_KEYS = new Set(['probe_ip', 'source_ip', 'local_ip', 'bind_ip', 'egress_ip',
  'probe_ip_actual', 'actual_ip', 'actual_local_ip', 'requested_source_ip']);
// Any probe_ip* key, and any *_ip key naming our side of the connection.
const PROBE_IP_KEY_RE = /^probe_ip|(?:^|_)(?:source|local|bind|egress|actual|requested)(?:_[a-z]+)*_ip(?:_actual)?$/;

export function isProbeIpKey(k: string): boolean {
  return PROBE_IP_KEYS.has(k) || PROBE_IP_KEY_RE.test(k);
}

const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const H = '[0-9a-fA-F]{1,4}';
const IPV6_RE = new RegExp(
  '(?<![0-9a-zA-Z:])(?:' +
  `(?:${H}:){7}${H}` +
  `|(?:${H}:){1,7}:` +
  `|(?:${H}:){1,6}:${H}` +
  `|(?:${H}:){1,5}(?::${H}){1,2}` +
  `|(?:${H}:){1,4}(?::${H}){1,3}` +
  `|(?:${H}:){1,3}(?::${H}){1,4}` +
  `|(?:${H}:){1,2}(?::${H}){1,5}` +
  `|${H}:(?::${H}){1,6}` +
  `|:(?:(?::${H}){1,7}|:)` +
  ')(?![0-9a-zA-Z:])', 'g');

export function redactIpLiterals(s: string): string {
  return s.replace(IPV4_RE, '[ip]').replace(IPV6_RE, '[ip]');
}

// Deep copy of a verification payload: drops probe-IP keys at any depth and replaces
// every IP literal in every string. Verification results never need to show an IP, so
// this is applied to all strings, not only free-text fields.
export function scrubVerification(v: unknown): unknown {
  if (typeof v === 'string') return redactIpLiterals(v);
  if (Array.isArray(v)) return v.map(scrubVerification);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (isProbeIpKey(k)) continue;
      out[k] = scrubVerification(val);
    }
    return out;
  }
  return v;
}

// Domain checks (/guest-check) describe the customer's own public DNS, where IP
// literals are legitimate content (e.g. SPF "ip4:" mechanisms) and the probe is never
// contacted. Only probe-IP keys are dropped there.
export function dropProbeIpKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropProbeIpKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (isProbeIpKey(k)) continue;
      out[k] = dropProbeIpKeys(val);
    }
    return out;
  }
  return v;
}

// VerifyFlow API keys (and their prefixes, which identify a key) are never shown to a client or
// written to a log, whatever an upstream message contains. Applied to every string a tool returns.
const SECRET_RE = /vf_(?:live|test)_[A-Za-z0-9_-]{6,}/g;

export function redactSecrets(s: string): string {
  return s.replace(SECRET_RE, '[redacted]');
}

/** Deep copy with redactSecrets applied to every string, including object keys. */
export function redactSecretsDeep<T>(v: T): T {
  if (typeof v === 'string') return redactSecrets(v) as T;
  if (Array.isArray(v)) return v.map(redactSecretsDeep) as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[redactSecrets(k)] = redactSecretsDeep(val);
    return out as T;
  }
  return v;
}
