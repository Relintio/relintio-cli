# Changelog

## 1.2.0

`verify` and `doctor` read the whole answer the control plane gives them, rather than the status code alone.

- **A licence whose domain receives no policy is no longer reported as active.** `/agent/verify` answers 200, `status: success` and a null payload when the domain is over the plan's site allowance or has been unlinked from the licence. The licence is fine; the site is unprotected, permanently and with nothing else to indicate it. Both commands read the status code and called that an all-clear, which turned the one answer that means "you are not protected" into the reassurance a person runs `doctor` to get. It is now a failure, with the control plane's own sentence and a pointer at the licence page.
- **An agent version the control plane refuses is a failure.** The refusal arrives as a 200 with `status: outdated`, because an agent that treated it as a transport error would retry in a loop. `doctor` read it as success and reported the licence active on a project the platform will not talk to.
- **The monthly event allowance is reported, as a warning.** `quota_status` has ridden on this response since metering moved to usage counters and nothing in the CLI looked at it. It is a warning and never a failure: going over the allowance withdraws no protection, so it must not fail a deployment pipeline, and a person who cannot see it approaching learns about it from an invoice.

## 1.1.0

`init` now finishes on nineteen of the twenty-one runtimes instead of ten, and what it reports as done is done.

- **The install declares the dependency, so `doctor` agrees with `init` on a fresh project.** `pip install` puts the package in whichever interpreter is first on `PATH` and `mvn dependency:get` puts it in the local repository, and neither writes a line the project keeps. So a Python or Java user ran `init`, was told it worked, and was told by `doctor` seconds later that the agent was not a declared dependency, about the same directory. Both were right. Python now uses Poetry, uv or pipenv when the project uses one, and otherwise adds the requirement to `requirements.txt` or to the `[project] dependencies` array of a PEP 621 `pyproject.toml`. Java writes the `<dependency>` into the pom, or the `implementation` line into the Gradle build. Indentation, ordering, quote style and comments are preserved, because the entry is written in the shape the file is already in.
- **Express, Nuxt, Vue, Svelte, Angular, Expo, Vercel, Supabase and Firebase are installed rather than described.** Nine runtimes fell through to no install command at all, so `init` printed the package name and left the work to you. They install now: the npm-published ones through the package manager your lockfile names, Expo through `expo install` so its SDK picks the version, and Supabase through `deno add` into the functions import map, because an Edge Function resolves through an import map and not a `package.json`. Firebase installs into `functions/`, which is the manifest Firebase actually deploys.
- **WordPress and Shopify say precisely what a person must do and where.** WordPress checks for `relintio-agent.zip` before reaching for `wp` and names Dashboard, Deployment, WordPress when it is not there, rather than running a command against a file that does not exist and reporting the result as a failed install. Shopify no longer exits three lines after detection: it reports that the app installs from the dashboard, writes no `.env`, because a licence key in a repository that never reads one is a secret spilled for nothing, and still verifies the licence, so an expired one is found now rather than in support.
- **`doctor` could never see a .NET install.** `dotnet add package` had always written the `PackageReference` correctly, but .NET had no entry in the table of manifests `doctor` reads, so the agent was reported missing on every run whatever was installed. Java had a quieter version of the same fault: Maven spells a coordinate across `<groupId>` and `<artifactId>`, so a pom that declared the agent perfectly did not contain the string being searched for.
- **`doctor` reported `null is not in this project's manifest` on Shopify**, which has no package anywhere on disk, and exited non-zero for it.
- **The package manager is read from the lockfile for every npm-published agent**, not only for Node and React. A pnpm Nuxt project was handed npm.
- `init` closes with "One step left" rather than "Protected." when it has left the developer something to do. Syncing a Python or Java environment is printed as a command rather than run, because the interpreter is the developer's to choose and the old behaviour is exactly how the manifest came to be missed.
- Project shapes that cannot be edited safely are refused with the one line to add: a repository holding both a pom and a Gradle build, a `pyproject.toml` whose dependencies are `dynamic`, a Python project that declares everything in `setup.py`, a Firebase project with no `functions/package.json`.
- `--dry-run` covers the new manifest edits. It prints the file and the package and writes nothing.

## 1.0.2

Documentation only. No change to behaviour.

- The "What it installs" table listed only the runtimes `init` installs for and said nothing about the other eleven, so a reader had no way to know that Express, Nuxt, Vue, Svelte, Angular, Expo, Vercel, Supabase and Firebase are detected and configured but not installed. Both sets are now listed, with what happens to each.
- Say that `pip install` and `mvn dependency:get` leave `requirements.txt` and `pom.xml` untouched, so a successful install on Python or Java is still reported as missing by `doctor`.
- Recommend `UP_LICENSE_KEY` in the environment over `--license-key`, and say why: an argument reaches shell history, the process list, and the transcript of any agent that runs it.

## 1.0.1

- Point `repository` at the public `Relintio/relintio-cli` mirror instead of the private monorepo. npm resolves relative README image paths against this field, so the previous value produced a dead Repository link and a broken logo on the package page.
- Use an absolute URL for the README logo so it renders wherever the README is syndicated.
- Run the test suite with bare `node --test`. Passing a glob is a semver-major feature added in Node 21 and never backported to 20, so CI failed on Node 18 and 20.
- Syntax-check wired output from a `.mjs` file rather than `--input-type=module` on stdin, which is not portable across supported Node versions.

## 1.0.0

First release.

- `init`: detect the runtime, install the agent SDK, write `UP_LICENSE_KEY` and `UP_API_URL`, wire Express automatically, print a snippet for every other runtime, then verify the license against the control plane.
- `verify` checks a license against `POST /v1/verify` and exits non-zero when it is not active. `--json` for pipelines.
- `doctor` gives a read-only report of everything that would stop the project being protected.
- Detection for all twelve runtimes, ordered so WordPress beats a stray `composer.json`, Shopify beats its `package.json`, and React beats Node.
- Package manager inferred from the lockfile: npm, pnpm, yarn, bun, pip, poetry, uv, composer, go, bundler, cargo, maven, dotnet, zig.
- `.env` edits are surgical: existing keys are rewritten where they already sit.
- `.env` is added to `.gitignore` on every run when the project is a git repo.
- Zero runtime dependencies.
