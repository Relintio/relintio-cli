import path from 'node:path';
import fs from 'node:fs';
import { detect, alreadyInstalled, readEnvFile, guessDomain, packageManagerFor } from '../detect.mjs';
import { BY_ID } from '../runtimes.mjs';
import { DEFAULT_API_URL, looksLikeLicenseKey } from '../env.mjs';
import { verifyLicense } from '../verify.mjs';
import * as ui from '../ui.mjs';

/**
 * Report everything that would stop this project from being protected,
 * without changing a single file. Safe to run in CI.
 */
export async function doctor(args, { version }) {
  const dir = path.resolve(args.cwd || process.cwd());
  const checks = [];

  const found = detect(dir);

  /*
   * `--runtime` is honoured here, not just in `init`.
   *
   * The flag is documented in `--help` as a global option, and both hints
   * below told the reader to reach for it, and this command then ignored it
   * and used detection anyway. So the advice a failing check gave you did
   * nothing, silently: `doctor --runtime php` on a repository that also has a
   * package.json reported Node, checked for the wrong package, and told you
   * the wrong thing was missing.
   *
   * Same resolution as `init`, including the unknown-id failure, so the two
   * commands cannot disagree about what an id means.
   */
  let runtime = found[0];
  let overridden = false;

  if (args.runtime) {
    const chosen = BY_ID[args.runtime];

    if (!chosen) {
      ui.fail(`Unknown runtime "${args.runtime}".`);
      ui.detail(`Known runtimes: ${Object.keys(BY_ID).join(', ')}`);
      return 1;
    }

    runtime = chosen;
    overridden = true;
  }

  checks.push(
    runtime
      ? { ok: true, label: `Runtime: ${runtime.label}${overridden ? ' (from --runtime)' : ''}` }
      : {
          ok: false,
          label: 'No supported runtime detected',
          hint: 'Run from the project root, or pass --runtime <id>.',
        },
  );

  // Only worth saying when detection is what decided. If the caller named a
  // runtime, an ambiguity they have already resolved is not a warning.
  if (!overridden && found.length > 1) {
    checks.push({
      ok: null,
      label: `Multiple runtimes matched: ${found.map((r) => r.label).join(', ')}`,
      hint: 'Pick one explicitly with --runtime.',
    });
  }

  if (runtime && !runtime.pkg) {
    // Shopify has no package anywhere on disk, and the missing-dependency
    // branch below read `runtime.pkg` straight into its label, so this check
    // used to report that "null is not in this project's manifest".
    checks.push({
      ok: true,
      label: `${runtime.label} installs from the dashboard, so there is nothing to declare here`,
      hint: runtime.docs,
    });
  } else if (runtime) {
    const installed = alreadyInstalled(runtime.id, dir);
    checks.push(
      installed
        ? { ok: true, label: `${runtime.pkg} is a declared dependency` }
        : {
            ok: false,
            label: `${runtime.pkg} is not in this project's manifest`,
            hint: `Run npx relintio init, or install it with ${packageManagerFor(runtime.id, dir)}.`,
          },
    );
  }

  const env = readEnvFile(dir);
  const licenseKey =
    args['license-key'] || process.env.UP_LICENSE_KEY || env.UP_LICENSE_KEY || '';

  checks.push(
    licenseKey
      ? {
          ok: looksLikeLicenseKey(licenseKey),
          label: licenseKey
            ? `License key present (${mask(licenseKey)})`
            : 'License key present',
          hint: looksLikeLicenseKey(licenseKey)
            ? undefined
            : 'The key does not match the expected UP_LIVE_… / UP_TEST_… shape.',
        }
      : {
          ok: false,
          label: 'UP_LICENSE_KEY is not set',
          hint: 'Add it to .env, or export it in the environment.',
        },
  );

  const apiUrl = env.UP_API_URL || process.env.UP_API_URL || DEFAULT_API_URL;
  const legacy = /relintio\.com\/api\b/.test(apiUrl);
  checks.push({
    ok: !legacy,
    label: `API URL: ${apiUrl}`,
    hint: legacy
      ? `That is the legacy host. Use ${DEFAULT_API_URL}.`
      : undefined,
  });

  const gitignored = isGitignored(dir, '.env');
  const hasEnvFile = fs.existsSync(path.join(dir, '.env'));
  const versioned =
    fs.existsSync(path.join(dir, '.git')) ||
    fs.existsSync(path.join(dir, '.gitignore'));
  if (hasEnvFile && versioned) {
    checks.push({
      ok: gitignored,
      label: gitignored ? '.env is ignored by git' : '.env is NOT ignored by git',
      hint: gitignored ? undefined : 'Add .env to .gitignore before committing.',
    });
  }

  const domain = args.domain || guessDomain(dir) || '';
  checks.push(
    domain
      ? { ok: true, label: `Domain: ${domain}` }
      : {
          ok: null,
          label: 'No domain inferred from this project',
          hint: 'Verification needs one. Pass --domain example.com.',
        },
  );

  if (licenseKey && !args.offline) {
    const result = await verifyLicense({ licenseKey, domain, apiUrl, agentVersion: version });
    checks.push(
      result.ok
        ? { ok: true, label: 'Control plane says the license is active' }
        : { ok: false, label: result.message, hint: result.hint },
    );

    // The allowance, when the answer carried one. Not a failure: going over it
    // withdraws no protection, so it must not fail a pipeline, and a person who
    // cannot see it coming finds out from an invoice instead.
    if (result.warning) {
      checks.push({ ok: null, label: result.warning, hint: result.warningHint });
    }
  }

  if (args.json) {
    const failed = checks.filter((c) => c.ok === false).length;
    ui.line(JSON.stringify({ dir, checks, failed }, null, 2));
    return failed ? 1 : 0;
  }

  ui.banner();
  for (const check of checks) {
    if (check.ok === true) ui.ok(check.label);
    else if (check.ok === false) ui.fail(check.label);
    else ui.warn(check.label);
    if (check.hint) ui.detail(check.hint);
  }
  ui.line();

  const failed = checks.filter((c) => c.ok === false).length;
  if (failed) {
    ui.line(`  ${failed} problem${failed === 1 ? '' : 's'} to fix.`);
    ui.line();
    return 1;
  }
  ui.line(`  ${ui.c.bold('All clear.')}`);
  ui.line();
  return 0;
}

function isGitignored(dir, file) {
  try {
    return fs
      .readFileSync(path.join(dir, '.gitignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .some((l) => l === file || l === `/${file}` || l === `${file}*`);
  } catch {
    return false;
  }
}

function mask(key) {
  if (key.length <= 12) return '***';
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}
