import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctor } from '../src/commands/doctor.mjs';
import { RUNTIMES } from '../src/runtimes.mjs';
import { HELP_TEXT } from '../src/cli.mjs';

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relintio-doctor-'));
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

/** Run doctor with JSON output captured, so the checks can be asserted on. */
async function run(args, dir) {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };

  let code;
  try {
    code = await doctor({ ...args, cwd: dir, offline: true, json: true }, { version: '0.0.0-test' });
  } finally {
    process.stdout.write = write;
  }

  return { code, report: JSON.parse(lines.join('')) };
}

test('doctor honours --runtime instead of silently detecting', async () => {
  // `--runtime` is documented as a global option and both of doctor's own
  // hints told the reader to reach for it, and doctor ignored it entirely:
  // it called detect() and used the first match. On a Laravel repository,
  // which has a package.json as well as a composer.json, `doctor --runtime
  // php` answered "Runtime: Node.js" and then reported @relintio/agent as the
  // missing dependency. The advice the failing check gave you did nothing.
  const dir = fixture({
    'composer.json': '{"require":{}}',
    'package.json': '{"name":"app","dependencies":{}}',
  });

  const detected = await run({}, dir);
  assert.equal(detected.report.checks[0].label, 'Runtime: Node.js');

  const chosen = await run({ runtime: 'php' }, dir);
  assert.match(chosen.report.checks[0].label, /^Runtime: PHP/);

  // And it checks the package that runtime actually installs, not the one
  // detection would have picked.
  const dependency = chosen.report.checks.find((c) => c.label.includes('manifest'));
  assert.ok(dependency, 'doctor reported no dependency check');
  assert.match(dependency.label, /relintio-agent\/agent/);
});

test('doctor refuses an unknown --runtime rather than falling back', async () => {
  // Falling back to detection here would be worse than failing: the caller
  // asked for something specific, and answering about a different runtime
  // reads as a passing check for a project that was never examined.
  const dir = fixture({ 'package.json': '{"name":"app"}' });

  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  let code;
  try {
    code = await doctor({ cwd: dir, offline: true, json: true, runtime: 'not-a-runtime' }, { version: '0.0.0-test' });
  } finally {
    process.stdout.write = write;
  }

  assert.equal(code, 1);
});

test('--help lists every runtime id the CLI accepts', () => {
  // The list was typed out and named twelve of the twenty-one, so `--runtime
  // nuxt` worked while --help said no such runtime existed.
  for (const runtime of RUNTIMES) {
    assert.ok(
      HELP_TEXT.includes(runtime.id),
      `--help does not mention the ${runtime.id} runtime`,
    );
  }
});

test('a runtime with no local package is not reported as a missing one', async () => {
  // Shopify has no package anywhere, and this check read `runtime.pkg`
  // straight into its label, so a correctly set-up store was told that
  // "null is not in this project's manifest" and doctor exited non-zero.
  const dir = fixture({ 'shopify.app.toml': 'name = "shop"' });
  const { report } = await run({}, dir);

  assert.equal(report.checks.some((c) => String(c.label).includes('null')), false);

  const dependency = report.checks.find((c) => String(c.label).includes('dashboard'));
  assert.ok(dependency, 'doctor said nothing about where Shopify installs from');
  assert.equal(dependency.ok, true);
});

test('doctor agrees with a declared dependency on every runtime init can finish', async () => {
  // The acceptance test for the whole change: what `init` writes is what
  // `doctor` reads. These are the manifests it writes, one per shape.
  const declared = {
    python: { 'requirements.txt': 'relintio-agent\n' },
    java: { 'pom.xml': '<project><dependencies><dependency><groupId>com.relintio</groupId><artifactId>relintio-agent</artifactId></dependency></dependencies></project>' },
    dotnet: { 'Api.csproj': '<Project><ItemGroup><PackageReference Include="Relintio.Agent" /></ItemGroup></Project>' },
    express: { 'package.json': '{"dependencies":{"express":"^4","@relintio/express":"^1"}}' },
    vue: { 'package.json': '{"dependencies":{"vue":"^3","@relintio/vue-agent":"^1"}}' },
    supabase: {
      'supabase/config.toml': '',
      'supabase/functions/deno.json': '{"imports":{"@relintio/supabase":"jsr:@relintio/supabase@^1.0.0"}}',
    },
    wordpress: { 'wp-config.php': '<?php', 'wp-content/plugins/relintio-agent/plugin.php': '<?php' },
  };

  for (const [id, files] of Object.entries(declared)) {
    const { report } = await run({}, fixture(files));
    const missing = report.checks.find((c) => String(c.label).includes("is not in this project's manifest"));

    assert.equal(missing, undefined, `doctor still reports ${id} as missing: ${missing?.label}`);
  }
});
