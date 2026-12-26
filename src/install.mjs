import fs from 'node:fs';
import path from 'node:path';
import { installCommand } from './runtimes.mjs';
import { packageManagerFor, javaBuildFiles } from './detect.mjs';
import {
  addRequirement,
  addPep621Dependency,
  addPomDependency,
  addGradleDependency,
} from './manifest.mjs';

/**
 * What `init` should actually do to get the agent declared in this project.
 *
 * The old answer was a bare argv, which is only the whole answer when the
 * package manager writes the manifest as part of installing. `pip install`
 * and `mvn dependency:get` do not: the first resolves into whichever
 * interpreter happens to be first on PATH and the second into `~/.m2`, and in
 * both cases the project still declares nothing, so the next clean build has no
 * agent in it and `doctor` correctly reports it missing seconds after `init`
 * reported success.
 *
 * So a plan is not a command. It is up to three things:
 *
 *   `command`  argv to run, in `cwd`, when a tool does the job properly.
 *   `edit`     a manifest rewritten in memory, so `--dry-run` can show the
 *              change and change nothing, and so a shape we cannot edit is
 *              refused before the file is opened for writing.
 *   `manual`   the exact sentences a human needs when neither of those applies.
 *
 * `after` carries the commands that are the developer's to run rather than
 * ours: syncing a virtualenv is not something an installer should do to an
 * interpreter it did not choose.
 */

function exists(...parts) {
  try {
    fs.accessSync(path.join(...parts));
    return true;
  } catch {
    return false;
  }
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function plan(fields) {
  return { command: null, cwd: null, edit: null, manual: [], after: [], summary: null, ...fields };
}

function fromManifestEdit(file, result, { after = [], line }) {
  if (result.status === 'present') {
    return plan({ summary: `${file} already declares it.` });
  }

  if (result.status === 'added') {
    return plan({
      edit: { file, contents: result.contents },
      summary: `Declare it in ${file}`,
      after,
    });
  }

  return plan({
    manual: [
      `Could not edit ${file} safely: ${result.reason}.`,
      `Add this line yourself: ${line}`,
    ],
  });
}

function pythonPlan(runtime, dir) {
  const pkg = runtime.pkg;
  const manager = packageManagerFor('python', dir);

  // Poetry, uv and pipenv all write the manifest as part of adding, so the
  // tool is always the better answer than editing the file behind its back.
  if (manager === 'poetry') return plan({ command: ['poetry', 'add', pkg] });
  if (manager === 'uv') return plan({ command: ['uv', 'add', pkg] });
  if (manager === 'pipenv') return plan({ command: ['pipenv', 'install', pkg] });

  const pyproject = read(path.join(dir, 'pyproject.toml'));

  if (pyproject !== null) {
    const result = addPep621Dependency(pyproject, pkg);

    // A pyproject that is not a PEP 621 project (tool configuration only) is
    // not a declaration of dependencies, so fall through to the requirements
    // file rather than inventing a `[project]` table for someone.
    if (result.status !== 'unsupported' || !exists(dir, 'requirements.txt')) {
      return fromManifestEdit('pyproject.toml', result, {
        after: ['pip install -e .'],
        line: `"${pkg}" in [project] dependencies`,
      });
    }
  }

  const requirements = read(path.join(dir, 'requirements.txt'));

  if (requirements !== null) {
    return fromManifestEdit('requirements.txt', addRequirement(requirements, pkg), {
      after: ['pip install -r requirements.txt'],
      line: pkg,
    });
  }

  return plan({
    manual: [
      'This project declares its dependencies in setup.py or nowhere the CLI can read.',
      `Add ${pkg} to it, then run pip install ${pkg} in the project's environment.`,
    ],
  });
}

function javaPlan(runtime, dir) {
  const coordinate = {
    groupId: runtime.pkg.split(':')[0],
    artifactId: runtime.pkg.split(':')[1],
    version: runtime.version,
  };
  const gradleLine = `${runtime.pkg}:${runtime.version}`;
  const { maven, gradle } = javaBuildFiles(dir);

  // Both signals present is a genuine question, not a tie to break: writing
  // into the wrong build file leaves the project exactly as unprotected as it
  // was and the developer with an edit they did not ask for.
  if (maven && gradle.length) {
    return plan({
      manual: [
        'This project has both a pom.xml and a Gradle build, so the CLI will not guess which one builds it.',
        `Maven: <dependency> for ${runtime.pkg} version ${runtime.version}.`,
        `Gradle: implementation '${gradleLine}'.`,
      ],
    });
  }

  if (maven) {
    const pom = read(path.join(dir, 'pom.xml'));
    return fromManifestEdit('pom.xml', addPomDependency(pom, coordinate), {
      after: ['mvn -q dependency:resolve'],
      line: `<dependency> for ${runtime.pkg} version ${runtime.version}`,
    });
  }

  if (gradle.length) {
    const file = gradle[0];
    const build = read(path.join(dir, file));
    const result = addGradleDependency(build, gradleLine, {
      kotlin: file.endsWith('.kts'),
    });

    return fromManifestEdit(file, result, {
      after: ['./gradlew dependencies'],
      line: `implementation '${gradleLine}'`,
    });
  }

  return plan({
    manual: [
      'No pom.xml or Gradle build file was found in this directory.',
      `Run init from the module that declares dependencies, or add ${gradleLine} by hand.`,
    ],
  });
}

function firebasePlan(runtime, dir) {
  // Firebase deploys `functions/package.json`, not the repository root, so
  // installing at the root produces a build that passes and a function that
  // ships without the agent in it.
  if (!exists(dir, 'functions', 'package.json')) {
    return plan({
      manual: [
        'Firebase deploys functions/package.json, and this project has none.',
        `Run firebase init functions, then run init again to install ${runtime.pkg} there.`,
      ],
    });
  }

  const functions = path.join(dir, 'functions');
  return plan({
    command: installCommand(runtime, packageManagerFor(runtime.id, functions)),
    cwd: functions,
    summary: 'Installing into functions/, which is the package.json Firebase deploys.',
  });
}

function supabasePlan(runtime, dir) {
  // Edge Functions are Deno, so the declaration lives in an import map rather
  // than a package.json, and `deno add` is the tool that writes one correctly.
  const candidates = [path.join(dir, 'supabase', 'functions'), path.join(dir, 'supabase')];
  const target = candidates.find((c) => exists(c));

  if (!target) {
    return plan({
      manual: [
        'No supabase/functions directory was found, so there is no import map to add to.',
        `Create a function first, then add "${runtime.pkg}": "jsr:${runtime.pkg}" to its deno.json imports.`,
      ],
    });
  }

  return plan({
    command: ['deno', 'add', `jsr:${runtime.pkg}`],
    cwd: target,
    summary: `Declaring it in the import map under ${path.relative(dir, target)}.`,
    manual: [
      `If deno is not available, add "${runtime.pkg}": "jsr:${runtime.pkg}" to ${path.relative(dir, target)}/deno.json under imports.`,
    ],
  });
}

function wordpressPlan(runtime, dir) {
  // The zip is licence-bound and generated per account, so it cannot be
  // fetched here. Saying that plainly beats running `wp` against a file that
  // is not there and reporting the failure as a broken install.
  if (!exists(dir, 'relintio-agent.zip')) {
    return plan({
      manual: [
        'The plugin zip is generated for your licence, so the CLI cannot download it.',
        'Get it from Dashboard, Deployment, WordPress, and save it here as relintio-agent.zip.',
        'Then run init again, or upload it at Plugins, Add New, Upload Plugin in wp-admin.',
      ],
    });
  }

  return plan({ command: runtime.install });
}

function shopifyPlan(runtime) {
  return plan({
    manual: [
      'Shopify is an app install rather than a package, so nothing goes into this repository.',
      'Install the Relintio app from Dashboard, Deployment, Shopify, and approve it in your store admin.',
      'The ScriptTag is registered for you on approval; there is no file here to change.',
    ],
  });
}

/**
 * The plan for a runtime in a directory. Reads the project, writes nothing.
 */
export function planInstall(runtime, dir) {
  switch (runtime.id) {
    case 'python':
      return pythonPlan(runtime, dir);
    case 'java':
      return javaPlan(runtime, dir);
    case 'firebase':
      return firebasePlan(runtime, dir);
    case 'supabase':
      return supabasePlan(runtime, dir);
    case 'wordpress':
      return wordpressPlan(runtime, dir);
    case 'shopify':
      return shopifyPlan(runtime);
    default: {
      const command = installCommand(runtime, packageManagerFor(runtime.id, dir));
      if (command) return plan({ command });

      return plan({
        manual: [`Install ${runtime.pkg} yourself. See ${runtime.docs}`],
      });
    }
  }
}
