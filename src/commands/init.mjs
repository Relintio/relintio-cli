import fs from 'node:fs';
import path from 'node:path';
import { BY_ID } from '../runtimes.mjs';
import { planInstall } from '../install.mjs';
import {
  detect,
  alreadyInstalled,
  guessDomain,
  readEnvFile,
} from '../detect.mjs';
import {
  upsertEnv,
  writeEnv,
  ensureGitignored,
  looksLikeLicenseKey,
  DEFAULT_API_URL,
} from '../env.mjs';
import { SNIPPETS, findNodeEntry, wireExpress, commitWiring, preloadInstructions } from '../wire.mjs';
import { verifyLicense } from '../verify.mjs';
import { run, which } from '../run.mjs';
import * as ui from '../ui.mjs';

export async function init(args, { version }) {
  const dir = path.resolve(args.cwd || process.cwd());
  const dry = Boolean(args['dry-run']);
  const assumeYes = Boolean(args.yes) || !ui.interactive();

  ui.banner();
  if (dry) ui.warn('Dry run: nothing will be written or installed.');

  // ---- 1. runtime -------------------------------------------------------
  let runtime;
  if (args.runtime) {
    runtime = BY_ID[args.runtime];
    if (!runtime) {
      ui.fail(`Unknown runtime "${args.runtime}".`);
      ui.detail(`Known runtimes: ${Object.keys(BY_ID).join(', ')}`);
      return 1;
    }
  } else {
    const found = detect(dir);
    if (found.length === 0) {
      ui.fail(`No supported runtime found in ${dir}.`);
      ui.detail('Run this from your project root, or pass --runtime <id>.');
      ui.detail(`Known runtimes: ${Object.keys(BY_ID).join(', ')}`);
      return 1;
    }
    runtime = found[0];
    if (found.length > 1) {
      ui.warn(
        `More than one runtime matched: ${found.map((r) => r.label).join(', ')}.`,
      );
      ui.detail(
        `Continuing with ${runtime.label}. Pass --runtime <id> to choose another.`,
      );
    }
  }

  ui.ok(`Detected ${ui.c.bold(runtime.label)} in ${ui.c.gray(dir)}`);

  if (runtime.companion) ui.warn(runtime.note);

  /*
   * Where the licence key belongs on this runtime.
   *
   * Shopify used to return here, three lines after detection, which meant a
   * merchant learned nothing about their licence and the command reported
   * success without checking anything. Shopify is still an app install rather
   * than a package, so nothing goes into the repository, but the licence is
   * exactly as capable of being expired, and finding that out is worth a run.
   * So the early exit is gone and the key is optional instead of required.
   */
  const keyLivesInDashboard = runtime.env === 'dashboard';

  // ---- 2. license key ---------------------------------------------------
  const existingEnv = readEnvFile(dir);
  let licenseKey =
    args['license-key'] ||
    process.env.UP_LICENSE_KEY ||
    existingEnv.UP_LICENSE_KEY ||
    '';

  if (!licenseKey && !assumeYes && !keyLivesInDashboard) {
    ui.line();
    ui.detail('Find your key at https://relintio.com/licenses');
    licenseKey = await ui.ask('License key:');
  }

  if (!licenseKey && !keyLivesInDashboard) {
    ui.fail('No license key.');
    ui.detail(
      'Pass --license-key UP_LIVE_..., or set UP_LICENSE_KEY in the environment.',
    );
    return 1;
  }

  if (!licenseKey) {
    ui.line();
    ui.warn('No license key available, so the licence itself cannot be checked.');
    ui.detail('Set UP_LICENSE_KEY in the environment to have init confirm it is active.');
  }

  if (licenseKey && !looksLikeLicenseKey(licenseKey)) {
    ui.warn('That does not look like a Relintio key (expected UP_LIVE_… or UP_TEST_…).');
    ui.detail('Continuing anyway. Verification will be the real test.');
  }

  const apiUrl = args['api-url'] || existingEnv.UP_API_URL || DEFAULT_API_URL;
  const domain = args.domain || guessDomain(dir) || '';

  // ---- 3. install -------------------------------------------------------
  // Whether a human still has to do something the CLI could not. The closing
  // line reads differently when they do, because "Protected." on a project
  // that is not yet protected is the failure this command exists to avoid.
  let outstanding = false;

  ui.line();
  if (args['no-install']) {
    ui.step('Skipping install (--no-install).');
  } else if (runtime.pkg && alreadyInstalled(runtime.id, dir)) {
    ui.ok(`${runtime.pkg} is already a dependency.`);
  } else {
    const result = await install(runtime, dir, { dry });
    if (result.code) return result.code;
    outstanding = result.outstanding;
  }

  // ---- 4. configuration -------------------------------------------------
  ui.line();
  if (keyLivesInDashboard) {
    // Writing a licence key into a repository that never reads one would be a
    // secret spilled for nothing.
    ui.step('No .env written: this integration reads its licence from the dashboard.');
  } else {
    const envResult = upsertEnv(dir, {
      UP_LICENSE_KEY: licenseKey,
      UP_API_URL: apiUrl,
    });

    if (dry) {
      ui.step(`Would write ${path.basename(envResult.target)}:`);
      ui.detail(`UP_LICENSE_KEY=${mask(licenseKey)}`);
      ui.detail(`UP_API_URL=${apiUrl}`);
    } else {
      writeEnv(envResult);
      const changed = [...envResult.added, ...envResult.updated];
      if (changed.length) {
        ui.ok(
          `${envResult.existed ? 'Updated' : 'Created'} .env (${changed.join(', ')})`,
        );
      } else {
        ui.ok('.env already had the right values.');
      }

      const ignore = ensureGitignored(dir);
      if (ignore.changed) ui.ok('Added .env to .gitignore');
      else if (ignore.needed && !ignore.alreadyIgnored) {
        ui.warn('.env is not ignored by git. Do not commit your license key.');
      }
    }
  }

  // ---- 5. wiring --------------------------------------------------------
  ui.line();
  if (args['no-wire']) {
    ui.step('Skipping wiring (--no-wire).');
  } else {
    await wire(dir, runtime, { dry, assumeYes });
  }

  // ---- 6. verify --------------------------------------------------------
  ui.line();
  if (!licenseKey) {
    ui.step('Skipping verification: no license key to check.');
  } else if (args['no-verify'] || dry) {
    ui.step('Skipping verification.');
    ui.detail('Run `npx relintio verify` once the app can reach the internet.');
  } else {
    ui.step('Verifying the license against the control plane…');
    const result = await verifyLicense({
      licenseKey,
      domain,
      apiUrl,
      agentVersion: version,
    });
    if (result.ok) {
      ui.ok(
        `License is active${domain ? ` for ${ui.c.bold(domain)}` : ''}.`,
      );
    } else {
      ui.fail(result.message);
      if (result.hint) ui.detail(result.hint);
      if (result.code === 'domain-required' && !domain) {
        ui.detail('The CLI could not infer your domain from this project.');
      }
      ui.line();
      ui.detail('Only verification failed. The install itself is in place.');
      return 2;
    }
  }

  // ---- done -------------------------------------------------------------
  ui.line();
  if (dry) {
    ui.line(`  ${ui.c.bold('Nothing was changed.')} ${ui.c.gray('Re-run without --dry-run to apply.')}`);
    ui.line();
    return 0;
  }
  if (outstanding) {
    ui.line(`  ${ui.c.bold('One step left.')} ${ui.c.gray(runtime.docs)}`);
    ui.line();
    ui.detail('Do the step above, then run `npx relintio doctor` to confirm.');
    ui.line();
    return 0;
  }

  ui.line(`  ${ui.c.bold('Protected.')} ${ui.c.gray(runtime.docs)}`);
  ui.line();
  ui.detail('Start in observe mode, watch the dashboard for a day, then enforce.');
  ui.line();
  return 0;
}

/**
 * Carry out the install plan for this runtime.
 *
 * Order is deliberate. A manifest edit is computed before anything is written,
 * so `--dry-run` can print the exact change without opening the file, and a
 * manifest shape the CLI cannot edit safely is reported as the one line to add
 * rather than rewritten badly.
 *
 * Returns the exit code to stop on, or zero, plus whether the developer was
 * left with a step of their own.
 */
async function install(runtime, dir, { dry }) {
  const plan = planInstall(runtime, dir);

  if (plan.summary && !plan.command && !plan.edit) {
    ui.ok(plan.summary);
    return { code: 0, outstanding: false };
  }

  if (plan.edit) {
    const target = path.join(dir, plan.edit.file);

    if (dry) {
      ui.step(`Would add ${ui.c.bold(runtime.pkg)} to ${ui.c.bold(plan.edit.file)}.`);
    } else {
      fs.writeFileSync(target, plan.edit.contents, 'utf8');
      ui.ok(`Declared ${runtime.pkg} in ${plan.edit.file}`);
    }

    // The environment is the developer's to choose. Resolving into whichever
    // interpreter or wrapper happens to be first on PATH is how the old
    // `pip install` managed to succeed against a virtualenv nobody uses.
    for (const command of plan.after) {
      ui.detail(`Then sync your environment: ${command}`);
    }

    return { code: 0, outstanding: false };
  }

  if (plan.command) {
    const cwd = plan.cwd || dir;
    if (plan.summary) ui.detail(plan.summary);

    if (dry) {
      ui.step(`Would run: ${ui.c.bold(plan.command.join(' '))}`);
      return { code: 0, outstanding: false };
    }

    if (!(await which(plan.command[0]))) {
      ui.warn(`${plan.command[0]} is not on PATH.`);
      ui.detail(`Run this yourself, then re-run init: ${plan.command.join(' ')}`);
      for (const sentence of plan.manual) ui.detail(sentence);
      return { code: 0, outstanding: true };
    }

    ui.step(`Running ${ui.c.bold(plan.command.join(' '))}`);
    const { code, error } = await run(plan.command, { cwd });

    if (code !== 0) {
      ui.fail(`Install failed${error ? `: ${error.message}` : ` (exit ${code})`}.`);
      ui.detail('Fix the error above, then run `npx relintio init` again.');
      return { code: 1, outstanding: true };
    }

    ui.ok(`Installed ${runtime.pkg}`);
    return { code: 0, outstanding: false };
  }

  ui.warn('This one cannot be finished from the command line.');
  for (const sentence of plan.manual) ui.detail(sentence);
  ui.detail(runtime.docs);
  return { code: 0, outstanding: true };
}

async function wire(dir, runtime, { dry, assumeYes }) {
  const snippet = SNIPPETS[runtime.id];

  if (runtime.id === 'node') {
    const entry = findNodeEntry(dir);
    if (!entry) {
      ui.warn('Could not find your server entry file.');
      printSnippet(snippet);
      return;
    }

    const result = wireExpress(dir, entry);

    if (result.already) {
      ui.ok(`${entry} is already wired.`);
      return;
    }

    if (!result.applied) {
      ui.warn(`Left ${entry} alone: ${result.reason}.`);
      printSnippet(snippet);
      ui.line();
      ui.detail('Or wire nothing at all and use the zero-code preload:');
      for (const l of preloadInstructions().split('\n')) ui.detail(l);
      return;
    }

    if (dry) {
      ui.step(`Would register the middleware in ${ui.c.bold(entry)}.`);
      return;
    }

    const yes =
      assumeYes ||
      (await ui.confirm(`Register the middleware in ${ui.c.bold(entry)}?`));

    if (!yes) {
      printSnippet(snippet);
      return;
    }

    commitWiring(dir, result);
    ui.ok(`Registered the middleware in ${entry}`);
    return;
  }

  if (runtime.id === 'wordpress') {
    ui.step('No source to change: the plugin registers itself once it is active.');
    ui.detail(runtime.docs);
    return;
  }

  if (runtime.id === 'shopify') {
    ui.step('No source to change: the ScriptTag is served by the storefront.');
    ui.detail(runtime.docs);
    return;
  }

  printSnippet(snippet);
}

function printSnippet(snippet) {
  if (!snippet?.code) return;
  ui.step(`Add this to ${snippet.file}:`);
  ui.line();
  for (const l of snippet.code.trimEnd().split('\n')) ui.line(l ? `    ${l}` : '');
}

function mask(key) {
  if (key.length <= 12) return '***';
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}
