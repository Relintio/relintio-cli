import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyLicense, interpret, PROTOCOL_VERSION } from '../src/verify.mjs';

function stubFetch(status, body = {}) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options, payload: JSON.parse(options.body) });
    return { status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('posts the agent contract payload to /verify', async () => {
  const fetchImpl = stubFetch(200, { status: 'ok' });
  await verifyLicense({
    licenseKey: 'UP_LIVE_abcdefgh',
    domain: 'example.com',
    apiUrl: 'https://api.relintio.com/v1',
    fetchImpl,
  });

  const [call] = fetchImpl.calls;
  assert.equal(call.url, 'https://api.relintio.com/v1/verify');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.payload.license_key, 'UP_LIVE_abcdefgh');
  assert.equal(call.payload.domain, 'example.com');
  assert.equal(call.payload.protocol_version, PROTOCOL_VERSION);
  assert.equal(call.payload.agent_kind, 'cli');
});

test('does not double the slash when the api url has a trailing one', async () => {
  const fetchImpl = stubFetch(200, {});
  await verifyLicense({
    licenseKey: 'k',
    apiUrl: 'https://api.relintio.com/v1/',
    fetchImpl,
  });
  assert.equal(fetchImpl.calls[0].url, 'https://api.relintio.com/v1/verify');
});

test('omits the domain rather than sending an empty one', async () => {
  const fetchImpl = stubFetch(200, {});
  await verifyLicense({ licenseKey: 'k', domain: '', fetchImpl });
  assert.equal('domain' in fetchImpl.calls[0].payload, false);
});

test('refuses to call the API without a key', async () => {
  const fetchImpl = stubFetch(200, {});
  const result = await verifyLicense({ licenseKey: '', fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'no-key');
  assert.equal(fetchImpl.calls.length, 0);
});

test('maps every documented API outcome', () => {
  assert.equal(interpret(200, { status: 'ok' }).ok, true);
  assert.equal(interpret(401, { message: 'Invalid License' }).code, 'invalid-key');
  assert.equal(interpret(403, { message: 'License Suspended' }).code, 'suspended');
  assert.equal(interpret(422, { message: 'Domain required' }).code, 'domain-required');
  assert.equal(interpret(429).code, 'rate-limited');
  assert.equal(interpret(503).code, 'server-error');
});

test('an expired subscription is a failure even though the API returns 200', () => {
  const result = interpret(200, {
    status: 'expired',
    message: 'Subscription expired. Protection disabled.',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'expired');
  assert.match(result.hint, /renew/i);
});

test('a suspended body on a 200 is also a failure', () => {
  assert.equal(interpret(200, { status: 'suspended' }).ok, false);
});

test('surfaces a network failure as a network failure', async () => {
  const fetchImpl = async () => {
    throw new Error('ECONNREFUSED');
  };
  const result = await verifyLicense({ licenseKey: 'k', fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'network');
  assert.match(result.message, /ECONNREFUSED/);
});

test('surfaces a timeout as a timeout', async () => {
  const fetchImpl = async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  };
  const result = await verifyLicense({ licenseKey: 'k', fetchImpl, timeoutMs: 1000 });
  assert.equal(result.code, 'timeout');
});

test('a body that is not JSON does not crash the check', async () => {
  const fetchImpl = async () => ({
    status: 200,
    json: async () => {
      throw new Error('not json');
    },
  });
  const result = await verifyLicense({ licenseKey: 'k', fetchImpl });
  assert.equal(result.ok, true);
});

/*
 * The three answers that look like success on the wire and are not, or are not
 * the whole story. Every one of them arrives as a 200 with `status: success` or
 * a status word this command did not read, so reading the status code alone
 * printed "the license is active" at a project that was not protected.
 */
test('a licence whose domain receives no policy is not an all-clear', () => {
  const overLimit = interpret(200, {
    status: 'success',
    encrypted: false,
    payload: null,
    message: 'Domain limit reached (3/3). Upgrade plan.',
  });

  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.code, 'not-enforcing');
  assert.match(overLimit.message, /Domain limit/);

  const unlinked = interpret(200, {
    status: 'success',
    encrypted: false,
    payload: null,
    message: 'Domain unlinked from this license.',
  });

  assert.equal(unlinked.ok, false);
  assert.equal(unlinked.code, 'not-enforcing');
});

test('an agent version the control plane refuses is a failure', () => {
  const result = interpret(200, {
    status: 'outdated',
    message: 'Agent version outdated. Please update to the latest version.',
    minimum_version: '0.3.0',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'outdated');
  assert.match(result.hint, /0\.3\.0/);
});

test('the monthly allowance is reported as a warning and never as a failure', () => {
  const warned = interpret(200, {
    status: 'success',
    encrypted: true,
    payload: 'x',
    quota_status: 'warning',
    quota_used: 900,
    quota_limit: 1000,
  });

  assert.equal(warned.ok, true);
  assert.match(warned.warning, /allowance/);

  const clean = interpret(200, { status: 'success', encrypted: true, payload: 'x' });

  assert.equal(clean.ok, true);
  assert.equal(clean.warning, undefined);
});
