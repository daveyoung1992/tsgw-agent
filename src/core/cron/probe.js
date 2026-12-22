import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIG_NAME = 'pi-toolkit-cron.json';
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT = 20;
const MAX_TIMEOUT = 60;
const decode = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

function requireValid(condition, field) {
  if (!condition) throw new Error(`Invalid cron configuration: ${field}`);
}

function record(value, required, optional, field) {
  requireValid(
    value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    field,
  );
  requireValid(
    required.every((key) => Object.hasOwn(value, key)) &&
      Reflect.ownKeys(value).every((key) => required.includes(key) || optional.includes(key)),
    field,
  );
}

function identifier(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value) &&
    value !== 'prototype'
  );
}

function dictionary(value, field) {
  requireValid(
    value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    field,
  );
  const keys = Reflect.ownKeys(value);
  requireValid(keys.length <= 256 && keys.every(identifier), field);
}

function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function uniqueList(value, predicate, field) {
  requireValid(
    Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 256 &&
      [...value].every(predicate) &&
      new Set(value).size === value.length,
    field,
  );
}

function validPath(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const [pathname, query, extra] = value.split('?');
  return (
    /^\/[a-zA-Z0-9._~/-]*$/.test(pathname) &&
    !pathname.includes('//') &&
    !pathname.split('/').some((part) => part === '.' || part === '..') &&
    extra === undefined &&
    (query === undefined ||
      /^[a-zA-Z0-9._~-]+=[a-zA-Z0-9._~-]*(?:&[a-zA-Z0-9._~-]+=[a-zA-Z0-9._~-]*)*$/.test(query))
  );
}

function parseOrigin(value) {
  requireValid(typeof value === 'string' && value.length <= 2048, 'origins.origin');
  let url;
  try {
    url = new URL(value);
  } catch {
    requireValid(false, 'origins.origin');
  }
  requireValid(['http:', 'https:'].includes(url.protocol) && value === url.origin, 'origins.origin');
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  requireValid(
    isIP(hostname) ||
      (hostname.length <= 253 &&
        hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))),
    'origins.origin',
  );
  requireValid(!url.port || integer(Number(url.port), 1, 65535), 'origins.origin port');
  return { protocol: url.protocol, hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80) };
}

function parseIp(address) {
  if (typeof address !== 'string' || address.includes('%')) return null;
  const family = isIP(address);
  if (family === 4) {
    const value = address.split('.').reduce((number, part) => (number << 8n) | BigInt(part), 0n);
    return { family, value };
  }
  if (family !== 6) return null;
  // URL's IPv6 serializer also expands an embedded dotted IPv4 tail into hex.
  const normalized = new URL('http:' + '//[' + address + ']').hostname.slice(1, -1);
  const [left, right] = normalized.split('::');
  const leading = left ? left.split(':') : [];
  const trailing = right ? right.split(':') : [];
  const groups =
    right === undefined
      ? leading
      : [...leading, ...Array(8 - leading.length - trailing.length).fill('0'), ...trailing];
  const value = groups.reduce((number, group) => (number << 16n) | BigInt('0x' + group), 0n);
  return { family, value };
}

function mapped(ip) {
  return ip.family === 6 && ip.value >> 32n === 0xffffn;
}

function parseCidr(cidr) {
  requireValid(typeof cidr === 'string' && cidr.length <= 64, 'origins.allowedCidrs');
  const [address, prefix, extra] = cidr.split('/');
  const ip = parseIp(address);
  const bits = ip?.family === 4 ? 32 : 128;
  requireValid(
    ip &&
      !mapped(ip) &&
      extra === undefined &&
      /^[1-9][0-9]{0,2}$/.test(prefix) &&
      integer(Number(prefix), 1, bits),
    'origins.allowedCidrs',
  );
  const shift = BigInt(bits - Number(prefix));
  requireValid((ip.value >> shift) << shift === ip.value, 'origins.allowedCidrs');
  return { family: ip.family, network: ip.value, shift };
}

function allowedAddress(address, family, ranges) {
  const ip = parseIp(address);
  return (
    ip &&
    family === ip.family &&
    ip.value !== 0n &&
    !mapped(ip) &&
    ranges.some((range) => range.family === ip.family && ip.value >> range.shift === range.network >> range.shift)
  );
}

function validStatus(status) {
  return integer(status, 200, 599) && (status < 300 || status >= 400);
}

function validateJsonRule(method, rule) {
  record(rule, ['field', 'equals'], [], 'probes.expectedJson');
  requireValid(
    method === 'GET' &&
      identifier(rule.field) &&
      (rule.equals === null ||
        typeof rule.equals === 'boolean' ||
        Number.isFinite(rule.equals) ||
        (typeof rule.equals === 'string' && rule.equals.length <= 1024)),
    'probes.expectedJson',
  );
}

function validateConfig(config) {
  record(config, ['schemaVersion', 'enabled', 'maxConcurrency', 'projects', 'origins', 'probes'], [], 'root');
  requireValid(config.schemaVersion === 1, 'schemaVersion');
  requireValid(typeof config.enabled === 'boolean', 'enabled');
  requireValid(integer(config.maxConcurrency, 1, 32), 'maxConcurrency');
  for (const field of ['projects', 'origins', 'probes']) dictionary(config[field], field);

  for (const origin of Object.values(config.origins)) {
    record(origin, ['origin', 'allowedCidrs'], [], 'origins entry');
    const target = parseOrigin(origin.origin);
    uniqueList(origin.allowedCidrs, (cidr) => typeof cidr === 'string', 'origins.allowedCidrs');
    const ranges = origin.allowedCidrs.map(parseCidr);
    const family = isIP(target.hostname);
    if (family) requireValid(allowedAddress(target.hostname, family, ranges), 'origins.origin address');
  }
  for (const probe of Object.values(config.probes)) {
    record(
      probe,
      ['originRef', 'method', 'paths', 'path', 'expectedStatus'],
      ['timeoutSeconds', 'expectedJson'],
      'probes entry',
    );
    requireValid(identifier(probe.originRef) && Object.hasOwn(config.origins, probe.originRef), 'probes.originRef');
    requireValid(['GET', 'HEAD'].includes(probe.method), 'probes.method');
    uniqueList(probe.paths, validPath, 'probes.paths');
    requireValid(probe.paths.includes(probe.path), 'probes.path');
    uniqueList(probe.expectedStatus, validStatus, 'probes.expectedStatus');
    if (Object.hasOwn(probe, 'timeoutSeconds'))
      requireValid(integer(probe.timeoutSeconds, 1, MAX_TIMEOUT), 'probes.timeoutSeconds');
    if (Object.hasOwn(probe, 'expectedJson')) validateJsonRule(probe.method, probe.expectedJson);
  }
  for (const project of Object.values(config.projects)) {
    record(project, ['cwd', 'probes'], [], 'projects entry');
    requireValid(typeof project.cwd === 'string' && isAbsolute(project.cwd), 'projects.cwd');
    let validDirectory = false;
    try {
      validDirectory = realpathSync(project.cwd) === project.cwd && statSync(project.cwd).isDirectory();
    } catch {
      /* Invalid or unavailable. */
    }
    requireValid(validDirectory, 'projects.cwd');
    requireValid(
      Array.isArray(project.probes) &&
        project.probes.length <= 256 &&
        [...project.probes].every((ref) => identifier(ref) && Object.hasOwn(config.probes, ref)) &&
        new Set(project.probes).size === project.probes.length,
      'projects.probes',
    );
  }
  return config;
}

function parseConfig(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    requireValid(false, 'JSON');
  }
  // JSON.parse accepts duplicate keys. Reject ambiguous authorization entries,
  // including escaped spellings of an existing key, before using the object.
  const containers = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/gs)) {
    if (token === '{') containers.push(new Set());
    else if (token === '[') containers.push(null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = containers.at(-1);
      requireValid(!keys.has(key), 'duplicate JSON key');
      keys.add(key);
    }
  }
  return validateConfig(config);
}

function readConfig(file, allowMissing) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    requireValid(false, 'file open');
  }
  try {
    const stat = fstatSync(fd);
    requireValid(
      stat.isFile() &&
        (stat.mode & 0o7777) === 0o600 &&
        typeof process.getuid === 'function' &&
        stat.uid === process.getuid(),
      'file owner or mode',
    );
    requireValid(stat.size <= MAX_CONFIG_BYTES, 'file size');
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    requireValid(length <= MAX_CONFIG_BYTES, 'file size');
    let text;
    try {
      text = decode(bytes.subarray(0, length));
    } catch {
      requireValid(false, 'UTF-8');
    }
    return parseConfig(text);
  } finally {
    closeSync(fd);
  }
}

/** Read the instance administrator's config; absence disables Cron. */
export function loadConfig(agentDir) {
  return readConfig(join(agentDir, CONFIG_NAME), true);
}

function digestOf(value) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((key) => [key, item[key]]),
            )
          : item,
      ),
    )
    .digest('hex');
}

/** Resolve an authorized task to a detached, JSON-serializable execution snapshot. */
export function resolveProbe(config, projectId, executor) {
  requireValid(config !== null && config !== undefined, 'disabled');
  validateConfig(config);
  requireValid(config.enabled, 'disabled');
  requireValid(identifier(projectId) && Object.hasOwn(config.projects, projectId), 'projectId');
  record(executor, ['kind', 'ref'], ['timeoutSeconds', 'path'], 'executor');
  const project = config.projects[projectId];
  requireValid(
    executor.kind === 'probe' && identifier(executor.ref) && project.probes.includes(executor.ref),
    'executor.ref',
  );
  const probe = config.probes[executor.ref];
  const origin = config.origins[probe.originRef];
  const path = Object.hasOwn(executor, 'path') ? executor.path : probe.path;
  const maxTimeoutSeconds = probe.timeoutSeconds ?? DEFAULT_TIMEOUT;
  const timeoutSeconds = Object.hasOwn(executor, 'timeoutSeconds') ? executor.timeoutSeconds : maxTimeoutSeconds;
  requireValid(probe.paths.includes(path), 'executor.path');
  requireValid(integer(timeoutSeconds, 1, maxTimeoutSeconds), 'executor.timeoutSeconds');
  const definition = {
    projectId,
    cwd: project.cwd,
    ref: executor.ref,
    originRef: probe.originRef,
    origin: origin.origin,
    allowedCidrs: [...origin.allowedCidrs].sort(),
    method: probe.method,
    paths: [...probe.paths].sort(),
    defaultPath: probe.path,
    path,
    expectedStatus: [...probe.expectedStatus].sort((a, b) => a - b),
    maxTimeoutSeconds,
    timeoutSeconds,
  };
  if (probe.expectedJson)
    definition.expectedJson = { field: probe.expectedJson.field, equals: probe.expectedJson.equals };
  return { ...definition, digest: digestOf(definition) };
}

function requestFailure(error, finish) {
  if (error?.code === 'ECONNREFUSED') finish('unhealthy', 'connection_refused');
  else if (error?.code === 'ETIMEDOUT') finish('unhealthy', 'timeout');
  else if (error?.code === 'HPE_HEADER_OVERFLOW') finish('error', 'response_headers_too_large');
  else if (typeof error?.code === 'string' && error.code.startsWith('HPE_')) finish('error', 'invalid_response');
  else if (
    typeof error?.code === 'string' &&
    /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(error.code)
  )
    finish('error', 'tls_failed');
  else finish('error', 'request_failed');
}

function observeResponse(response, definition, finish) {
  const status = response.statusCode;
  if (!integer(status, 200, 599)) return finish('error', 'invalid_response');
  if (status >= 300 && status < 400) return finish('unhealthy', 'redirect');
  const length = response.headers['content-length'];
  if (length !== undefined) {
    if (typeof length !== 'string' || !/^\d+$/.test(length)) return finish('error', 'invalid_response');
    if (definition.method !== 'HEAD' && Number(length) > MAX_RESPONSE_BYTES)
      return finish('error', 'response_too_large');
  }
  const checkJson = definition.expectedJson && definition.expectedStatus.includes(status);
  if (checkJson && response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
    return finish('error', 'invalid_response');
  }
  let bytes = 0;
  const chunks = [];
  response.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) finish('error', 'response_too_large');
    else if (checkJson) chunks.push(chunk);
  });
  response.on('end', () => {
    if (!response.complete) return finish('error', 'invalid_response');
    if (!definition.expectedStatus.includes(status)) return finish('unhealthy', `http_status_${status}`);
    if (checkJson) {
      let body;
      try {
        body = JSON.parse(decode(Buffer.concat(chunks)));
      } catch {
        return finish('error', 'invalid_response');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return finish('error', 'invalid_response');
      const { field, equals } = definition.expectedJson;
      if (!Object.hasOwn(body, field) || body[field] !== equals) return finish('unhealthy', 'response_mismatch');
    }
    finish('healthy', 'expected_response');
  });
}

/** Execute only a resolved snapshot from the trusted host. The host owns reload and revocation. */
export async function runProbe(resolved, signal) {
  if (signal?.aborted) return { result: 'error', reason: 'aborted' };
  let definition, target, ranges;
  try {
    const { digest, ...fields } = resolved;
    requireValid(digest === digestOf(fields), 'resolved digest');
    // Detach from the caller before asynchronous DNS and HTTP callbacks run.
    definition = JSON.parse(JSON.stringify(fields));
    target = parseOrigin(definition.origin);
    uniqueList(definition.allowedCidrs, (cidr) => typeof cidr === 'string', 'origins.allowedCidrs');
    ranges = definition.allowedCidrs.map(parseCidr);
    uniqueList(definition.paths, validPath, 'probes.paths');
    uniqueList(definition.expectedStatus, validStatus, 'probes.expectedStatus');
    requireValid(
      ['GET', 'HEAD'].includes(definition.method) &&
        definition.paths.includes(definition.path) &&
        integer(definition.maxTimeoutSeconds, 1, MAX_TIMEOUT) &&
        integer(definition.timeoutSeconds, 1, definition.maxTimeoutSeconds),
      'resolved probe',
    );
    if (Object.hasOwn(definition, 'expectedJson')) validateJsonRule(definition.method, definition.expectedJson);
  } catch {
    return { result: 'error', reason: 'invalid_probe' };
  }

  return new Promise((resolveResult) => {
    let done = false,
      request,
      response,
      requestStarted = false;
    const duration = definition.timeoutSeconds * 1000;
    const deadline = performance.now() + duration;
    const timer = setTimeout(
      () => finish(requestStarted ? 'unhealthy' : 'error', requestStarted ? 'timeout' : 'dns_timeout'),
      duration,
    );
    function abort() {
      finish('error', 'aborted');
    }
    function finish(result, reason) {
      if (done) return;
      done = true;
      if (reason !== 'aborted' && performance.now() >= deadline) {
        result = requestStarted ? 'unhealthy' : 'error';
        reason = requestStarted ? 'timeout' : 'dns_timeout';
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      response?.destroy();
      request?.destroy();
      resolveResult({ result, reason });
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();

    function connect(error, addresses) {
      if (done) return;
      if (performance.now() >= deadline) return finish('error', 'dns_timeout');
      if (error || !Array.isArray(addresses) || !addresses.length) return finish('error', 'dns_failed');
      // Fail closed on a mixed answer set. Only the selected, checked address
      // is ever returned to Node's connector, even if it requests all answers.
      if (!addresses.every((item) => item && allowedAddress(item.address, item.family, ranges))) {
        return finish('error', 'address_not_allowed');
      }
      const { address, family } = addresses[0];
      if (performance.now() >= deadline) return finish('error', 'dns_timeout');
      requestStarted = true;
      try {
        const transport = target.protocol === 'https:' ? https : http;
        request = transport.request(
          {
            ...target,
            method: definition.method,
            path: definition.path,
            agent: false,
            family,
            autoSelectFamily: false,
            maxHeaderSize: MAX_HEADER_BYTES,
            insecureHTTPParser: false,
            rejectUnauthorized: true,
            headers: { 'Accept-Encoding': 'identity' },
            ...(target.protocol === 'https:' && !isIP(target.hostname) ? { servername: target.hostname } : {}),
            lookup(hostname, options, callback) {
              if (!done && performance.now() >= deadline) finish('unhealthy', 'timeout');
              if (done || hostname !== target.hostname || (options.family && options.family !== family)) {
                return callback(new Error('Pinned lookup rejected'));
              }
              if (options.all) return callback(null, [{ address, family }]);
              callback(null, address, family);
            },
          },
          (incoming) => {
            response = incoming;
            response.on('error', () => finish('error', 'invalid_response'));
            response.on('aborted', () => finish('error', 'invalid_response'));
            response.on('close', () => finish('error', 'invalid_response'));
            if (done) return response.destroy();
            if (performance.now() >= deadline) return finish('unhealthy', 'timeout');
            observeResponse(response, definition, finish);
          },
        );
        request.on('error', (error) => requestFailure(error, finish));
        request.on('upgrade', (incoming, socket) => {
          socket.destroy();
          finish('error', 'invalid_response');
        });
        if (done) return request.destroy();
        request.end();
      } catch {
        finish('error', 'request_failed');
      }
    }
    try {
      const family = isIP(target.hostname);
      if (family) connect(null, [{ address: target.hostname, family }]);
      else dns.lookup(target.hostname, { all: true, verbatim: true }, connect);
    } catch {
      finish('error', 'dns_failed');
    }
  });
}

// Direct CLI entry point for validating an administrator's staged file.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireValid(process.argv.length === 3 && isAbsolute(process.argv[2]), 'CLI path');
    readConfig(process.argv[2], false);
  } catch {
    process.stderr.write('Cron configuration validation failed.\n');
    process.exitCode = 1;
  }
}
