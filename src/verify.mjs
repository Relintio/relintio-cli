import { DEFAULT_API_URL } from './env.mjs';

export const PROTOCOL_VERSION = 1;

/**
 * Call the control plane's /verify endpoint the same way an agent does.
 *
 * This is the only step that proves the install actually works: it
 * confirms the key resolves, the subscription is live, and the domain
 * is bound. Every failure mode the API can return is mapped to a
 * human-readable outcome rather than a raw status code.
 */
export async function verifyLicense({
  licenseKey,
  domain,
  apiUrl = DEFAULT_API_URL,
  agentVersion = '1.0.0',
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!licenseKey) {
    return { ok: false, code: 'no-key', message: 'No license key was provided.' };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(apiUrl);
  } catch {
    return { ok: false, code: 'invalid-url', message: `Invalid API URL: ${apiUrl}` };
  }

  const isLoopback =
    parsedUrl.hostname === 'localhost' ||
    parsedUrl.hostname === '127.0.0.1' ||
    parsedUrl.hostname === '[::1]';

  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopback)) {
    return {
      ok: false,
      code: 'insecure-url',
      message: 'Refusing to send a license key over an insecure URL. Use https:// (http:// is allowed only for localhost).',
    };
  }

  const url = `${apiUrl.replace(/\/+$/, '')}/verify`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  let body = {};

  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': `relintio-cli/${agentVersion}`,
      },
      body: JSON.stringify({
        license_key: licenseKey,
        domain: domain || undefined,
        protocol_version: PROTOCOL_VERSION,
        agent_kind: 'cli',
        agent_type: 'cli',
        agent_version: agentVersion,
      }),
      signal: controller.signal,
    });
    body = await response.json().catch(() => ({}));
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'timeout' : 'network',
      message: aborted
        ? `No response from ${url} within ${timeoutMs / 1000}s.`
        : `Could not reach ${url}: ${error?.message ?? error}`,
    };
  } finally {
    clearTimeout(timer);
  }

  return interpret(response.status, body, url);
}

export function interpret(status, body = {}, url = '') {
  const message = body?.message;

  if (status === 401) {
    return {
      ok: false,
      code: 'invalid-key',
      status,
      message: message || 'That license key was not recognised.',
      hint: 'Copy the key again from https://relintio.com/licenses.',
    };
  }

  if (status === 403) {
    return {
      ok: false,
      code: 'suspended',
      status,
      message: message || 'This license is suspended.',
      hint: 'Check the license status at https://relintio.com/licenses.',
    };
  }

  if (status === 422) {
    return {
      ok: false,
      code: 'domain-required',
      status,
      message: message || 'This license needs a domain before it can verify.',
      hint: 'Re-run with --domain example.com, or add the domain at https://relintio.com/licenses.',
    };
  }

  if (status === 429) {
    return {
      ok: false,
      code: 'rate-limited',
      status,
      message: 'The API is rate limiting this key right now.',
      hint: 'Wait a minute and run `npx relintio verify` again.',
    };
  }

  if (status >= 500) {
    return {
      ok: false,
      code: 'server-error',
      status,
      message: `${url} returned ${status}.`,
      hint: 'Check https://status.relintio.com, then try again.',
    };
  }

  if (body?.status === 'expired') {
    return {
      ok: false,
      code: 'expired',
      status,
      message: message || 'The subscription on this license has expired.',
      hint: 'Protection is disabled until you renew at https://relintio.com/subscribe.',
    };
  }

  if (body?.status === 'suspended') {
    return {
      ok: false,
      code: 'suspended',
      status,
      message: message || 'This license is suspended.',
    };
  }

  /*
   * The control plane refuses an out-of-date agent with a 200.
   *
   * It has to: an agent that treats a refusal as a transport failure retries in
   * a loop, and one that treats it as fatal unprotects the site. But this
   * command read the status code and called it active, so `doctor` printed
   * "the license is active" at a project whose agent the platform will not talk
   * to. That is the one thing this command exists to catch.
   */
  if (body?.status === 'outdated') {
    return {
      ok: false,
      code: 'outdated',
      status,
      message:
        message || 'The control plane is refusing this agent version as too old.',
      hint: body?.minimum_version
        ? `Upgrade the agent to ${body.minimum_version} or newer.`
        : 'Upgrade the agent to the current release.',
    };
  }

  /*
   * A successful answer that carries no policy is not a protected site.
   *
   * `/agent/verify` answers 200 with `status: success`, a null payload and a
   * sentence when the domain is over the plan's site allowance or has been
   * unlinked from the licence. The licence is genuinely fine; the site is
   * genuinely unprotected, permanently and silently, and it is the exact
   * failure a person runs this command to find. Reading only the status code
   * turned the one answer that means "you are not protected" into an all-clear.
   *
   * Distinguished by the null payload rather than by matching the sentence: the
   * wording is the control plane's to change and there are several of them.
   */
  if (status >= 200 && status < 300 && body?.status === 'success' && body?.payload === null) {
    return {
      ok: false,
      code: 'not-enforcing',
      status,
      message:
        message || 'The license is active but this domain is not receiving a policy.',
      hint: 'Check the domain against the licence at https://relintio.com/licenses.',
    };
  }

  if (status >= 200 && status < 300) {
    /*
     * The allowance is a billing state and never a security one: going over it
     * withdraws nothing. Reported so a deploy pipeline can see it coming, and
     * reported as a warning rather than a failure so it cannot fail a build
     * over an invoice.
     */
    const quota = body?.quota_status;

    return {
      ok: true,
      code: 'active',
      status,
      body,
      ...(quota && quota !== 'ok'
        ? {
            warning: `Monthly event allowance: ${quota}.`,
            warningHint: 'Protection is unaffected. This is a billing threshold.',
          }
        : {}),
    };
  }

  return {
    ok: false,
    code: 'unexpected',
    status,
    message: message || `Unexpected response (${status}) from ${url}.`,
  };
}
