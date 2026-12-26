import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planInstall } from '../src/install.mjs';
import { RUNTIMES, BY_ID, installCommand } from '../src/runtimes.mjs';
import { packageManagerFor, alreadyInstalled } from '../src/detect.mjs';

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relintio-install-'));
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

function planFor(id, files) {
  const dir = fixture(files);
  return { dir, plan: planInstall(BY_ID[id], dir) };
}

/*
 * The invariant this whole file exists for.
 *
 * `init` reported success and `doctor` reported the agent missing seconds
 * later, on the same directory, because installing and declaring are two acts
 * and two runtimes only did the first. Whatever a plan does, carrying it out
 * has to leave `alreadyInstalled` true, or the two commands disagree again.
 */
function carryOut(dir, plan) {
  if (plan.edit) fs.writeFileSync(path.join(dir, plan.edit.file), plan.edit.contents, 'utf8');
  return plan;
}

// ── every runtime gets an answer ───────────────────────────────────────────

test('every runtime has something to do, and says what', () => {
  // Eleven of the twenty-one fell through to `return null`, so `init` printed
  // "install it manually" and named nothing else. A plan now always carries a
  // command, an edit, or the sentences a human needs.
  for (const runtime of RUNTIMES) {
    const dir = fixture({});
    const plan = planInstall(runtime, dir);
    const answered = Boolean(plan.command) || Boolean(plan.edit) || plan.manual.length > 0;

    assert.ok(answered, `${runtime.id} has no plan at all`);
  }
});

test('every npm-published agent installs with the project package manager', () => {
  const npm = RUNTIMES.filter((r) => r.manager === 'npm');

  // Seven of these nine were unhandled, for no reason other than that only
  // node and react had a case arm.
  assert.equal(npm.length, 9, 'the npm-published set changed size');

  for (const runtime of npm) {
    const lockfiles = { yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml', bun: 'bun.lockb' };

    for (const [manager, lockfile] of Object.entries(lockfiles)) {
      const dir = fixture({ 'package.json': '{}', [lockfile]: '' });
      assert.deepEqual(
        installCommand(runtime, packageManagerFor(runtime.id, dir)),
        [manager, 'add', runtime.pkg],
        `${runtime.id} on ${manager}`,
      );
    }
  }
});

// ── Python ─────────────────────────────────────────────────────────────────

test('python picks the tool that declares, and edits when there is none', () => {
  const cases = [
    [{ 'pyproject.toml': '[tool.poetry]\n' }, ['poetry', 'add', 'relintio-agent']],
    [{ 'pyproject.toml': '[project]\n', 'uv.lock': '' }, ['uv', 'add', 'relintio-agent']],
    [{ Pipfile: '[packages]\n' }, ['pipenv', 'install', 'relintio-agent']],
  ];

  for (const [files, command] of cases) {
    const { plan } = planFor('python', files);
    assert.deepEqual(plan.command, command, JSON.stringify(files));
    assert.equal(plan.edit, null);
  }
});

test('a bare requirements project is declared, not just installed into', () => {
  // This is the reported bug. `pip install` put the package in an environment
  // nobody had chosen and left the file that decides the next build untouched.
  const { dir, plan } = planFor('python', { 'requirements.txt': 'django>=4.2\n' });

  assert.equal(plan.command, null);
  assert.equal(plan.edit.file, 'requirements.txt');
  assert.equal(alreadyInstalled('python', dir), false);

  carryOut(dir, plan);

  assert.equal(alreadyInstalled('python', dir), true);
  assert.equal(planInstall(BY_ID.python, dir).edit, null, 'a second run would edit again');
});

test('a PEP 621 project is declared in pyproject, not in a requirements file', () => {
  const { dir, plan } = planFor('python', {
    'pyproject.toml': '[project]\nname = "shop"\ndependencies = ["uvicorn"]\n',
    'requirements.txt': '-e .\n',
  });

  assert.equal(plan.edit.file, 'pyproject.toml');
  carryOut(dir, plan);
  assert.equal(alreadyInstalled('python', dir), true);
});

test('a pyproject that only configures tools falls through to requirements.txt', () => {
  const { plan } = planFor('python', {
    'pyproject.toml': '[tool.black]\nline-length = 88\n',
    'requirements.txt': 'django\n',
  });

  assert.equal(plan.edit.file, 'requirements.txt');
});

test('a setup.py project is told the line rather than edited', () => {
  const { plan } = planFor('python', { 'setup.py': 'from setuptools import setup\n' });

  assert.equal(plan.edit, null);
  assert.equal(plan.command, null);
  assert.ok(plan.manual.some((l) => l.includes('relintio-agent')));
});

test('the environment sync is named, never run', () => {
  // Installing into whichever interpreter is first on PATH is what the old
  // `pip install` did, and it is why the manifest was the thing that got
  // missed. The developer chooses the interpreter.
  const { plan } = planFor('python', { 'requirements.txt': '' });
  assert.deepEqual(plan.after, ['pip install -r requirements.txt']);
});

// ── Java ───────────────────────────────────────────────────────────────────

test('maven is declared in the pom, and doctor agrees afterwards', () => {
  const { dir, plan } = planFor('java', {
    'pom.xml': '<project>\n    <dependencies>\n    </dependencies>\n</project>\n',
  });

  assert.equal(plan.command, null, 'mvn dependency:get downloads without declaring');
  assert.equal(plan.edit.file, 'pom.xml');
  assert.equal(alreadyInstalled('java', dir), false);

  carryOut(dir, plan);

  assert.equal(alreadyInstalled('java', dir), true);
  assert.equal(planInstall(BY_ID.java, dir).edit, null);
});

test('gradle is declared in the build file, groovy or kotlin', () => {
  for (const file of ['build.gradle', 'build.gradle.kts']) {
    const { dir, plan } = planFor('java', { [file]: 'dependencies {\n}\n' });

    assert.equal(plan.edit.file, file);
    carryOut(dir, plan);
    assert.equal(alreadyInstalled('java', dir), true, file);
  }
});

test('a project with both build systems is asked rather than guessed at', () => {
  const { plan } = planFor('java', { 'pom.xml': '<project/>', 'build.gradle': 'dependencies {}' });

  assert.equal(plan.edit, null);
  assert.equal(plan.command, null);
  assert.ok(plan.manual.some((l) => l.includes('Maven')));
  assert.ok(plan.manual.some((l) => l.includes('Gradle')));
});

test('the java coordinate carries a version, because both build tools demand one', () => {
  assert.match(BY_ID.java.version, /^\d+\.\d+\.\d+$/);
});

// ── the platform integrations ──────────────────────────────────────────────

test('firebase installs into functions/, which is what deploys', () => {
  const { dir, plan } = planFor('firebase', {
    'firebase.json': '{}',
    'package.json': '{}',
    'functions/package.json': '{"dependencies":{}}',
  });

  assert.equal(path.relative(dir, plan.cwd), 'functions');
  assert.deepEqual(plan.command, ['npm', 'install', '@relintio/firebase']);
});

test('firebase without a functions package.json says so instead of installing at the root', () => {
  const { plan } = planFor('firebase', { 'firebase.json': '{}', 'package.json': '{}' });

  assert.equal(plan.command, null);
  assert.ok(plan.manual.some((l) => l.includes('functions/package.json')));
});

test('firebase reads the manifest it deploys, not the one at the root', () => {
  const dir = fixture({
    'firebase.json': '{}',
    'package.json': '{"dependencies":{"@relintio/firebase":"^1.0.0"}}',
    'functions/package.json': '{"dependencies":{}}',
  });

  // The root one is not deployed, so an agent declared only there ships
  // nothing. It counts anyway, because a monorepo may hoist; what must not
  // happen is functions/ being ignored.
  const deployed = fixture({
    'firebase.json': '{}',
    'functions/package.json': '{"dependencies":{"@relintio/firebase":"^1.0.0"}}',
  });

  assert.equal(alreadyInstalled('firebase', deployed), true);
  assert.equal(alreadyInstalled('firebase', dir), true);
  assert.equal(alreadyInstalled('firebase', fixture({ 'firebase.json': '{}' })), false);
});

test('supabase declares itself in the functions import map', () => {
  const { dir, plan } = planFor('supabase', {
    'supabase/config.toml': 'project_id = "abc"',
    'supabase/functions/hello/index.ts': '',
  });

  assert.deepEqual(plan.command, ['deno', 'add', 'jsr:@relintio/supabase']);
  assert.equal(path.relative(dir, plan.cwd), path.join('supabase', 'functions'));
  // Deno may not be on the machine, so the one line has to be printable.
  assert.ok(plan.manual.some((l) => l.includes('jsr:@relintio/supabase')));
});

test('supabase is declared once deno.json names it', () => {
  const dir = fixture({
    'supabase/config.toml': '',
    'supabase/functions/deno.json': '{"imports":{"@relintio/supabase":"jsr:@relintio/supabase@^1.0.0"}}',
  });

  assert.equal(alreadyInstalled('supabase', dir), true);
});

test('wordpress asks for the zip it cannot download, then activates it', () => {
  const without = planFor('wordpress', { 'wp-config.php': '<?php' });
  assert.equal(without.plan.command, null);
  assert.ok(without.plan.manual.some((l) => l.includes('relintio-agent.zip')));
  assert.ok(without.plan.manual.some((l) => l.includes('Dashboard')));

  const withZip = planFor('wordpress', { 'wp-config.php': '<?php', 'relintio-agent.zip': '' });
  assert.deepEqual(withZip.plan.command, ['wp', 'plugin', 'install', './relintio-agent.zip', '--activate']);
});

test('an activated wordpress plugin counts as installed', () => {
  const dir = fixture({
    'wp-config.php': '<?php',
    'wp-content/plugins/relintio-agent/relintio-agent.php': '<?php',
  });

  assert.equal(alreadyInstalled('wordpress', dir), true);
  assert.equal(alreadyInstalled('wordpress', fixture({ 'wp-config.php': '<?php' })), false);
});

test('shopify names the dashboard steps rather than exiting quietly', () => {
  const { plan } = planFor('shopify', { 'shopify.app.toml': 'name = "s"' });

  assert.equal(plan.command, null);
  assert.equal(plan.edit, null);
  assert.ok(plan.manual.length >= 2);
  assert.ok(plan.manual.some((l) => l.includes('Dashboard')));
});

// ── the check that used to be missing entirely ─────────────────────────────

test('a dotnet project reads its own csproj', () => {
  // `dotnet add package` had always written the PackageReference correctly.
  // The runtime simply had no entry in the manifest table, so `doctor`
  // reported it missing on every run no matter what was installed.
  const declared = fixture({
    'Api.csproj': '<Project><ItemGroup><PackageReference Include="Relintio.Agent" Version="0.2.0" /></ItemGroup></Project>',
  });

  assert.equal(alreadyInstalled('dotnet', declared), true);
  assert.equal(alreadyInstalled('dotnet', fixture({ 'Api.csproj': '<Project/>' })), false);
});

test('a maven pom is recognised even though it never spells the gradle coordinate', () => {
  // `com.relintio:relintio-agent` is not a substring of a pom that declares
  // it, so the old substring check answered no to a correct pom for ever.
  const dir = fixture({
    'pom.xml': '<project><dependencies><dependency><groupId>com.relintio</groupId><artifactId>relintio-agent</artifactId></dependency></dependencies></project>',
  });

  assert.equal(alreadyInstalled('java', dir), true);
});
