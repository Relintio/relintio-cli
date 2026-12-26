import fs from 'node:fs';
import path from 'node:path';
import { RUNTIMES, BY_ID } from './runtimes.mjs';
import { pomDeclares } from './manifest.mjs';

function exists(dir, name) {
  try {
    fs.accessSync(path.join(dir, name));
    return true;
  } catch {
    return false;
  }
}

function globExists(dir, pattern) {
  const ext = pattern.replace(/^\*/, '');
  try {
    return fs.readdirSync(dir).some((f) => f.endsWith(ext));
  } catch {
    return false;
  }
}

/** Every dependency name declared in a package.json, across all dep fields. */
export function nodeDependencies(dir) {
  const file = path.join(dir, 'package.json');
  if (!exists(dir, 'package.json')) return null;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const names = new Set();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const name of Object.keys(pkg[field] || {})) names.add(name);
  }
  return { pkg, names };
}

function matches(dir, runtime) {
  const { files = [], globs = [], deps, notDeps } = runtime.signals;

  const fileHit =
    files.some((f) =>
      f.startsWith('*') ? globExists(dir, f) : exists(dir, f),
    ) || globs.some((g) => globExists(dir, g));

  if (!fileHit) return false;

  if (deps || notDeps) {
    const node = nodeDependencies(dir);
    if (!node) return false;
    if (deps && !deps.some((d) => node.names.has(d))) return false;
    if (notDeps && notDeps.some((d) => node.names.has(d))) return false;
  }

  return true;
}

/**
 * Identify the runtime of the project rooted at `dir`.
 *
 * Returns every match in priority order, so the caller can tell the
 * difference between "one obvious answer" and "a monorepo or a
 * polyglot service that needs a human decision".
 */
export function detect(dir = process.cwd()) {
  return RUNTIMES.filter((r) => matches(dir, r));
}

/** Which JS package manager this project uses, from its lockfile. */
export function nodePackageManager(dir = process.cwd()) {
  if (exists(dir, 'bun.lockb') || exists(dir, 'bun.lock')) return 'bun';
  if (exists(dir, 'pnpm-lock.yaml')) return 'pnpm';
  if (exists(dir, 'yarn.lock')) return 'yarn';
  return 'npm';
}

/** Which Python package manager this project uses. */
export function pythonPackageManager(dir = process.cwd()) {
  if (exists(dir, 'uv.lock')) return 'uv';
  if (exists(dir, 'poetry.lock')) return 'poetry';
  try {
    const toml = fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8');
    if (toml.includes('[tool.poetry]')) return 'poetry';
    if (toml.includes('[tool.uv]')) return 'uv';
  } catch {
    /* not a pyproject project */
  }
  // Pipenv writes the Pipfile as it installs, which is the property that
  // matters here: it is a declaring installer, unlike bare pip.
  if (exists(dir, 'Pipfile')) return 'pipenv';
  return 'pip';
}

/** Which Java build files this directory has, which is not always one. */
export function javaBuildFiles(dir = process.cwd()) {
  return {
    maven: exists(dir, 'pom.xml'),
    gradle: ['build.gradle', 'build.gradle.kts'].filter((f) => exists(dir, f)),
  };
}

export function packageManagerFor(runtimeId, dir = process.cwd()) {
  const runtime = BY_ID[runtimeId];
  if (!runtime) return null;

  // Every npm-published agent takes the manager from the project's lockfile,
  // not from the table. The table only knows the registry.
  if (runtime.manager === 'npm') return nodePackageManager(dir);

  if (runtimeId === 'python') return pythonPackageManager(dir);
  if (runtimeId === 'java') {
    const java = javaBuildFiles(dir);
    return !java.maven && java.gradle.length ? 'gradle' : 'maven';
  }

  return runtime.manager;
}

function mentions(file, needle) {
  try {
    return fs.readFileSync(file, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

/** Every file in this directory that MSBuild would treat as a project. */
function dotnetProjects(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /\.(cs|fs|vb)proj$/.test(f))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/*
 * Where each runtime writes down what it depends on.
 *
 * This is the file `doctor` reads, so it has to be the file `init` writes. The
 * two disagreed on Python and Java because the install never wrote anything,
 * and on .NET for a duller reason: the runtime had no entry at all here, so a
 * `dotnet add package` that had genuinely edited the csproj was still reported
 * as missing on the very next command.
 */
const DECLARATIONS = {
  python: ['pyproject.toml', 'requirements.txt', 'Pipfile'],
  php: ['composer.json'],
  go: ['go.mod'],
  ruby: ['Gemfile'],
  rust: ['Cargo.toml'],
  zig: ['build.zig.zon'],
};

// Supabase Edge Functions resolve through an import map rather than a
// package.json, and Supabase's own layout puts the shared one beside the
// functions.
const DENO_IMPORT_MAPS = [
  'supabase/functions/deno.json',
  'supabase/functions/deno.jsonc',
  'supabase/functions/import_map.json',
  'supabase/deno.json',
  'deno.json',
  'deno.jsonc',
  'import_map.json',
];

/**
 * Is the agent already declared by this project? Cheap, best-effort,
 * per-runtime. A false negative only costs a redundant install; a false
 * positive would silently skip the step, so every check errs toward "no".
 *
 * This is also what makes `init` safe to run twice, so it has to answer for
 * every runtime `init` can now finish, not just the two it started with.
 */
export function alreadyInstalled(runtimeId, dir = process.cwd()) {
  const runtime = BY_ID[runtimeId];
  if (!runtime?.pkg) return false;

  if (runtime.manager === 'npm' || runtimeId === 'expo') {
    // Firebase deploys functions/package.json, so that is the manifest that
    // decides whether the deployed function has the agent in it.
    const roots = runtimeId === 'firebase' ? [path.join(dir, 'functions'), dir] : [dir];
    return roots.some((root) => Boolean(nodeDependencies(root)?.names.has(runtime.pkg)));
  }

  if (runtimeId === 'supabase') {
    return DENO_IMPORT_MAPS.some((name) => mentions(path.join(dir, name), runtime.pkg));
  }

  if (runtimeId === 'dotnet') {
    return dotnetProjects(dir).some((file) => mentions(file, runtime.pkg));
  }

  if (runtimeId === 'java') {
    // Maven spells the coordinate across two elements, so the Gradle form of
    // the same dependency is not a substring of a pom that declares it.
    const [groupId, artifactId] = runtime.pkg.split(':');
    const pom = readOrNull(path.join(dir, 'pom.xml'));

    return (
      (pom !== null && pomDeclares(pom, { groupId, artifactId })) ||
      ['build.gradle', 'build.gradle.kts'].some((name) =>
        mentions(path.join(dir, name), runtime.pkg),
      )
    );
  }

  if (runtimeId === 'wordpress') {
    // WordPress has no dependency file. The plugin directory is the record of
    // what is installed, which is what `wp plugin install` unpacks into.
    return exists(dir, 'wp-content/plugins/relintio-agent');
  }

  const manifests = DECLARATIONS[runtimeId];
  if (!manifests) return false;

  return manifests.some((name) => mentions(path.join(dir, name), runtime.pkg));
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Guess the domain this project serves, so `verify` has something to
 * bind the license to. Never fabricates: returns null when unsure.
 */
export function guessDomain(dir = process.cwd()) {
  const fromEnv = readEnvFile(dir);
  for (const key of ['APP_URL', 'SITE_URL', 'NEXT_PUBLIC_SITE_URL', 'URL']) {
    const value = fromEnv[key];
    if (!value) continue;
    try {
      const host = new URL(value).hostname;
      if (host && host !== 'localhost' && !host.startsWith('127.')) return host;
    } catch {
      /* not a URL */
    }
  }

  const node = nodeDependencies(dir);
  const homepage = node?.pkg?.homepage;
  if (homepage) {
    try {
      const host = new URL(homepage).hostname;
      if (host) return host;
    } catch {
      /* not a URL */
    }
  }

  return null;
}

/** Parse a .env file into a plain object. Missing file yields {}. */
export function readEnvFile(dir = process.cwd(), file = '.env') {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, file), 'utf8');
  } catch {
    return {};
  }
  return parseEnv(raw);
}

export function parseEnv(raw) {
  const out = {};
  for (const rawLine of raw.split('\n')) {
    const stripped = rawLine.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const eq = stripped.indexOf('=');
    if (eq < 1) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}
