/**
 * Edits to the dependency manifests that no package manager will edit for us.
 *
 * `pip install` and `mvn dependency:get` both put the package where the
 * runtime can import it and leave the project's declaration of what it depends
 * on exactly as it was, so the next clean checkout, the next container build
 * and `doctor` all disagree with the install that just reported success. The
 * dependency has to be written down, and writing it down is what these do.
 *
 * Every function here is a pure text transform. It takes the file as the author
 * wrote it and returns the file as the author would have written it, so the
 * caller can show the change under `--dry-run` without touching disk, and so a
 * shape this cannot handle is refused before anything is opened for writing.
 *
 * Three results, and the third is the important one:
 *
 *   `added`       here is the new text.
 *   `present`     the dependency is already declared; running twice is a no-op.
 *   `unsupported` this file is not a shape we can edit without guessing.
 *
 * `unsupported` carries a reason, because the honest answer to a manifest we
 * cannot edit safely is the one line for the human to add, not a mangled file.
 */

const ADDED = (contents) => ({ status: 'added', contents });
const PRESENT = { status: 'present' };
const UNSUPPORTED = (reason) => ({ status: 'unsupported', reason });

/** PEP 503 name comparison, so `Relintio_Agent` and `relintio-agent` are one. */
function normalisePythonName(name) {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function lineEnding(raw) {
  return raw.includes('\r\n') ? '\r\n' : '\n';
}

function indentOf(line) {
  return (line.match(/^[ \t]*/) || [''])[0];
}

/** The indentation of the line containing `index`. */
function indentAt(raw, index) {
  const start = raw.lastIndexOf('\n', index - 1) + 1;
  return indentOf(raw.slice(start, index));
}

// ── requirements.txt ───────────────────────────────────────────────────────

/**
 * Append a requirement, unless something already pins the same distribution.
 *
 * Nothing else in the file is touched: an `-r base.txt` include, an editable
 * install, a hash pin and a comment all survive, because a requirements file is
 * frequently ordered by hand and the order carries meaning to its author.
 */
export function addRequirement(raw, pkg) {
  const wanted = normalisePythonName(pkg);

  for (const line of raw.split(/\r?\n/)) {
    const body = line.split('#')[0].trim();
    if (!body || body.startsWith('-')) continue;

    const named = body.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
    if (named && normalisePythonName(named[1]) === wanted) return PRESENT;
  }

  const eol = lineEnding(raw);
  const base = raw === '' || raw.endsWith('\n') ? raw : raw + eol;

  return ADDED(`${base}${pkg}${eol}`);
}

// ── pyproject.toml, PEP 621 ────────────────────────────────────────────────

/** The span of a top-level TOML table, from its header to the next header. */
function tomlTable(raw, name) {
  const header = new RegExp(`^[ \\t]*\\[${name}\\][ \\t]*$`, 'm');
  const match = raw.match(header);
  if (!match) return null;

  const start = match.index + match[0].length;
  const rest = raw.slice(start);
  const next = rest.search(/^[ \t]*\[/m);

  return { start, end: next === -1 ? raw.length : start + next };
}

/** The span of an array literal, respecting quoted brackets inside it. */
function arraySpan(raw, from) {
  let depth = 0;
  let quote = null;

  for (let i = from; i < raw.length; i += 1) {
    const ch = raw[i];

    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      const eol = raw.indexOf('\n', i);
      i = eol === -1 ? raw.length : eol;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return { open: from, close: i };
    }
  }

  return null;
}

/**
 * Add a dependency to the `[project] dependencies` array of a PEP 621 file.
 *
 * The array's own layout decides the layout of the new entry: a one-line array
 * gains one more element on that line, a multi-line array gains one more line
 * at the end with the indentation and the trailing-comma habit of the entries
 * already there, and the quote character is whichever the author used.
 *
 * Two shapes are refused rather than guessed at. A `dynamic` declaration means
 * the dependency list is computed by the build backend and anything written
 * here would be ignored, and an absent array on a file that is not a PEP 621
 * project at all is not ours to invent.
 */
export function addPep621Dependency(raw, pkg) {
  const project = tomlTable(raw, 'project');
  if (!project) return UNSUPPORTED('there is no [project] table to add it to');

  const section = raw.slice(project.start, project.end);

  const dynamic = section.match(/^[ \t]*dynamic[ \t]*=[ \t]*\[/m);
  if (dynamic) {
    const span = arraySpan(raw, project.start + dynamic.index + dynamic[0].length - 1);
    const body = span ? raw.slice(span.open, span.close) : '';
    if (/["']dependencies["']/.test(body)) {
      return UNSUPPORTED('dependencies are declared dynamic, so the build backend decides them');
    }
  }

  const declaration = section.match(/^[ \t]*dependencies[ \t]*=[ \t]*\[/m);
  if (!declaration) return UNSUPPORTED('there is no [project] dependencies array');

  const span = arraySpan(raw, project.start + declaration.index + declaration[0].length - 1);
  if (!span) return UNSUPPORTED('the [project] dependencies array is not closed');

  const inner = raw.slice(span.open + 1, span.close);
  const wanted = normalisePythonName(pkg);

  for (const entry of inner.matchAll(/["']([^"']+)["']/g)) {
    const named = entry[1].match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
    if (named && normalisePythonName(named[1]) === wanted) return PRESENT;
  }

  const quote = (inner.match(/["']/) || ['"'])[0];
  const entry = `${quote}${pkg}${quote}`;

  if (!inner.includes('\n')) {
    const body = inner.trim() === '' ? entry : `${inner.replace(/,?\s*$/, '')}, ${entry}`;
    return ADDED(raw.slice(0, span.open + 1) + body + raw.slice(span.close));
  }

  const closeIndent = indentAt(raw, span.close);
  const lines = inner.split('\n');
  const last = lines.reduce((found, line, i) => (line.trim() === '' ? found : i), -1);

  if (last === -1) {
    const entryIndent = `${closeIndent}    `;
    const body = `\n${entryIndent}${entry},\n${closeIndent}`;
    return ADDED(raw.slice(0, span.open + 1) + body + raw.slice(span.close));
  }

  const entryIndent = indentOf(lines[last]) || `${closeIndent}    `;

  if (lines[last].trimEnd().endsWith(',')) {
    lines.splice(last + 1, 0, `${entryIndent}${entry},`);
  } else {
    lines[last] = `${lines[last].trimEnd()},`;
    lines.splice(last + 1, 0, `${entryIndent}${entry}`);
  }

  return ADDED(raw.slice(0, span.open + 1) + lines.join('\n') + raw.slice(span.close));
}

// ── pom.xml ────────────────────────────────────────────────────────────────

/**
 * Every element tag in an XML document, with comments, prologs, doctypes and
 * CDATA skipped so none of them can be mistaken for structure.
 */
function xmlTags(raw) {
  const tags = [];
  let i = 0;

  while (i < raw.length) {
    const open = raw.indexOf('<', i);
    if (open === -1) break;

    if (raw.startsWith('<!--', open)) {
      const end = raw.indexOf('-->', open);
      i = end === -1 ? raw.length : end + 3;
      continue;
    }
    if (raw.startsWith('<![CDATA[', open)) {
      const end = raw.indexOf(']]>', open);
      i = end === -1 ? raw.length : end + 3;
      continue;
    }
    if (raw.startsWith('<?', open) || raw.startsWith('<!', open)) {
      const end = raw.indexOf('>', open);
      i = end === -1 ? raw.length : end + 1;
      continue;
    }

    const close = raw.indexOf('>', open);
    if (close === -1) break;

    const body = raw.slice(open + 1, close);
    const closing = body.startsWith('/');
    const name = (closing ? body.slice(1) : body).trim().split(/[\s/]/)[0];

    tags.push({
      name,
      closing,
      selfClosing: body.endsWith('/'),
      start: open,
      end: close + 1,
    });

    i = close + 1;
  }

  return tags;
}

/**
 * The `<dependencies>` that belongs to the project itself.
 *
 * Depth is tracked rather than pattern-matched, because a pom commonly holds
 * three or four other `<dependencies>` elements, and the ones under
 * `<dependencyManagement>`, a `<profile>` or a `<plugin>` declare versions and
 * plugin dependencies rather than what the module compiles against. Writing
 * into any of those adds nothing to the build.
 */
function projectDependencies(raw) {
  const stack = [];
  let opened = null;

  for (const tag of xmlTags(raw)) {
    if (tag.selfClosing) continue;

    if (tag.closing) {
      const popped = stack.pop();
      if (opened && popped === 'dependencies' && stack.length === 1 && stack[0] === 'project') {
        return { innerStart: opened.end, innerEnd: tag.start };
      }
      continue;
    }

    stack.push(tag.name);

    if (!opened && stack.length === 2 && stack[0] === 'project' && tag.name === 'dependencies') {
      opened = tag;
    }
  }

  return null;
}

function mavenBlock(indent, unit, { groupId, artifactId, version }) {
  return [
    `${indent}<dependency>`,
    `${indent}${unit}<groupId>${groupId}</groupId>`,
    `${indent}${unit}<artifactId>${artifactId}</artifactId>`,
    `${indent}${unit}<version>${version}</version>`,
    `${indent}</dependency>`,
  ].join('\n');
}

/** Does this pom already declare the artifact, in any of its sections? */
export function pomDeclares(raw, { groupId, artifactId }) {
  const pattern = new RegExp(
    `<groupId>\\s*${groupId.replace(/\./g, '\\.')}\\s*</groupId>\\s*<artifactId>\\s*${artifactId}\\s*</artifactId>`,
  );
  return pattern.test(raw);
}

/**
 * Add a `<dependency>` to a pom, matching the indentation already in the file.
 *
 * A module with no `<dependencies>` of its own gets one, immediately before
 * `</project>`, which is where Maven's own archetypes put it.
 */
export function addPomDependency(raw, coordinate) {
  if (pomDeclares(raw, coordinate)) return PRESENT;

  const found = projectDependencies(raw);

  if (!found) {
    const close = raw.lastIndexOf('</project>');
    if (close === -1) return UNSUPPORTED('the file has no <project> element to add to');

    const indent = indentAt(raw, close);
    const unit = '    ';
    const lineStart = raw.lastIndexOf('\n', close - 1) + 1;
    const block = [
      `${indent}${unit}<dependencies>`,
      mavenBlock(`${indent}${unit}${unit}`, unit, coordinate),
      `${indent}${unit}</dependencies>`,
    ].join('\n');

    return ADDED(`${raw.slice(0, lineStart)}${block}\n${raw.slice(lineStart)}`);
  }

  const closeIndent = indentAt(raw, found.innerEnd);
  const firstChild = raw.slice(found.innerStart, found.innerEnd).match(/^([ \t]*)<dependency>/m);
  const childIndent = firstChild ? firstChild[1] : `${closeIndent}    `;
  const unit = childIndent.slice(closeIndent.length) || '    ';
  const block = mavenBlock(childIndent, unit, coordinate);

  const lineStart = raw.lastIndexOf('\n', found.innerEnd - 1) + 1;

  // An empty `<dependencies></dependencies>` written on one line has no line of
  // its own to insert before, so the element is opened out instead.
  if (lineStart <= found.innerStart) {
    const body = `\n${block}\n${closeIndent}`;
    return ADDED(raw.slice(0, found.innerStart) + body + raw.slice(found.innerEnd));
  }

  return ADDED(`${raw.slice(0, lineStart)}${block}\n${raw.slice(lineStart)}`);
}

// ── build.gradle and build.gradle.kts ──────────────────────────────────────

/** The span inside the braces of the first top-level `dependencies { }`. */
function gradleDependencies(raw) {
  // Anchored at column zero: `buildscript { dependencies { ... } }` declares
  // what the build script itself needs, not what the project compiles against,
  // and it is always nested and therefore indented.
  const match = raw.match(/^dependencies[ \t]*\{/m);
  if (!match) return null;

  let depth = 0;

  for (let i = match.index + match[0].length - 1; i < raw.length; i += 1) {
    if (raw[i] === '{') depth += 1;
    else if (raw[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return { innerStart: match.index + match[0].length, innerEnd: i };
      }
    }
  }

  return null;
}

/**
 * Add a dependency to a Gradle build file.
 *
 * The configuration is `implementation`, which is what a servlet filter on the
 * request path needs and what every Gradle quickstart for this agent shows.
 */
export function addGradleDependency(raw, coordinate, { kotlin = false } = {}) {
  const module = coordinate.split(':').slice(0, 2).join(':');
  if (raw.includes(module)) return PRESENT;

  const found = gradleDependencies(raw);
  if (!found) return UNSUPPORTED('there is no top-level dependencies block');

  const inner = raw.slice(found.innerStart, found.innerEnd);
  const closeIndent = indentAt(raw, found.innerEnd);
  const existing = inner.match(/^([ \t]+)\S/m);
  const entryIndent = existing ? existing[1] : `${closeIndent}    `;

  const quote = kotlin ? '"' : (inner.match(/implementation[ \t(]+(["'])/) || [null, "'"])[1];
  const entry = kotlin
    ? `${entryIndent}implementation(${quote}${coordinate}${quote})`
    : `${entryIndent}implementation ${quote}${coordinate}${quote}`;

  const lineStart = raw.lastIndexOf('\n', found.innerEnd - 1) + 1;

  if (lineStart <= found.innerStart) {
    return ADDED(
      `${raw.slice(0, found.innerStart)}\n${entry}\n${closeIndent}${raw.slice(found.innerEnd)}`,
    );
  }

  return ADDED(`${raw.slice(0, lineStart)}${entry}\n${raw.slice(lineStart)}`);
}
