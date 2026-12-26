import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addRequirement,
  addPep621Dependency,
  addPomDependency,
  addGradleDependency,
  pomDeclares,
} from '../src/manifest.mjs';

const JAVA = { groupId: 'com.relintio', artifactId: 'relintio-agent', version: '0.2.2' };

// ── requirements.txt ───────────────────────────────────────────────────────

test('appends a requirement and leaves the rest of the file alone', () => {
  const before = '# runtime\ndjango>=4.2  # web\nrequests\n';
  const after = addRequirement(before, 'relintio-agent');

  assert.equal(after.status, 'added');
  assert.equal(after.contents, `${before}relintio-agent\n`);
});

test('a requirements file with no trailing newline gains one', () => {
  const after = addRequirement('requests', 'relintio-agent');
  assert.equal(after.contents, 'requests\nrelintio-agent\n');
});

test('an already pinned requirement is left exactly as it was', () => {
  // The point of running init twice is that the second run does nothing, and
  // a pin the author chose is not ours to duplicate or to overwrite.
  for (const line of ['relintio-agent', 'relintio-agent==0.9.8', 'Relintio_Agent >= 0.9']) {
    assert.equal(addRequirement(`${line}\n`, 'relintio-agent').status, 'present', line);
  }
});

test('an include or an editable install is not read as a requirement name', () => {
  const after = addRequirement('-r base.txt\n-e .\n', 'relintio-agent');
  assert.equal(after.status, 'added');
});

// ── pyproject.toml ─────────────────────────────────────────────────────────

test('adds to a multi-line PEP 621 array in the style already there', () => {
  const before = [
    '[project]',
    'name = "shop"',
    'dependencies = [',
    '  "fastapi>=0.110",',
    '  "uvicorn",',
    ']',
    '',
    '[tool.ruff]',
    'line-length = 100',
  ].join('\n');

  const after = addPep621Dependency(before, 'relintio-agent');

  assert.equal(after.status, 'added');
  assert.match(after.contents, /  "uvicorn",\n  "relintio-agent",\n\]/);
  assert.match(after.contents, /\[tool\.ruff\]\nline-length = 100/);
});

test('an array without trailing commas does not grow one out of nowhere', () => {
  const before = '[project]\ndependencies = [\n    "uvicorn"\n]\n';
  const after = addPep621Dependency(before, 'relintio-agent');

  assert.equal(after.contents, '[project]\ndependencies = [\n    "uvicorn",\n    "relintio-agent"\n]\n');
});

test('a single-line array stays on one line, in its own quote style', () => {
  const after = addPep621Dependency("[project]\ndependencies = ['uvicorn']\n", 'relintio-agent');
  assert.equal(after.contents, "[project]\ndependencies = ['uvicorn', 'relintio-agent']\n");

  const empty = addPep621Dependency('[project]\ndependencies = []\n', 'relintio-agent');
  assert.equal(empty.contents, '[project]\ndependencies = ["relintio-agent"]\n');
});

test('a dependency already declared with a version marker is present', () => {
  const before = '[project]\ndependencies = [\n  "relintio-agent>=0.9",\n]\n';
  assert.equal(addPep621Dependency(before, 'relintio-agent').status, 'present');
});

test('an optional-dependencies entry is not mistaken for a declaration', () => {
  // `[project.optional-dependencies]` is a different table, and an extra the
  // project does not install by default is not the agent being installed.
  const before = [
    '[project]',
    'name = "shop"',
    'dependencies = ["uvicorn"]',
    '',
    '[project.optional-dependencies]',
    'dev = ["relintio-agent"]',
  ].join('\n');

  const after = addPep621Dependency(before, 'relintio-agent');
  assert.equal(after.status, 'added');
  assert.match(after.contents, /dependencies = \["uvicorn", "relintio-agent"\]/);
});

test('refuses a pyproject that has no [project] table rather than inventing one', () => {
  const result = addPep621Dependency('[tool.black]\nline-length = 88\n', 'relintio-agent');
  assert.equal(result.status, 'unsupported');
  assert.match(result.reason, /\[project\] table/);
});

test('refuses a project whose dependencies the build backend computes', () => {
  // Anything written into a `dynamic` list is ignored at build time, so an
  // edit here would be a silent no-op reported as a success.
  const before = '[project]\nname = "shop"\ndynamic = ["dependencies"]\n';
  const result = addPep621Dependency(before, 'relintio-agent');

  assert.equal(result.status, 'unsupported');
  assert.match(result.reason, /dynamic/);
});

// ── pom.xml ────────────────────────────────────────────────────────────────

const POM = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<project xmlns="http://maven.apache.org/POM/4.0.0">',
  '    <modelVersion>4.0.0</modelVersion>',
  '',
  '    <dependencyManagement>',
  '        <dependencies>',
  '            <dependency>',
  '                <groupId>org.springframework.boot</groupId>',
  '                <artifactId>spring-boot-dependencies</artifactId>',
  '            </dependency>',
  '        </dependencies>',
  '    </dependencyManagement>',
  '',
  '    <dependencies>',
  '        <dependency>',
  '            <groupId>org.springframework.boot</groupId>',
  '            <artifactId>spring-boot-starter-web</artifactId>',
  '        </dependency>',
  '    </dependencies>',
  '</project>',
  '',
].join('\n');

test('adds the dependency to the project block, not to dependencyManagement', () => {
  // A `<dependency>` under `<dependencyManagement>` sets a version for modules
  // that ask for the artifact. It puts nothing on the classpath, so an agent
  // written there is an agent that never runs.
  const after = addPomDependency(POM, JAVA);

  assert.equal(after.status, 'added');

  const managed = after.contents.indexOf('</dependencyManagement>');
  const added = after.contents.indexOf('<artifactId>relintio-agent</artifactId>');
  assert.ok(added > managed, 'the dependency landed inside dependencyManagement');

  assert.match(
    after.contents,
    /        <dependency>\n            <groupId>com\.relintio<\/groupId>\n            <artifactId>relintio-agent<\/artifactId>\n            <version>0\.2\.2<\/version>\n        <\/dependency>/,
  );
});

test('a pom with no dependencies block gets one before the closing project tag', () => {
  const after = addPomDependency('<project>\n    <modelVersion>4.0.0</modelVersion>\n</project>\n', JAVA);

  assert.equal(after.status, 'added');
  assert.match(after.contents, /<dependencies>[\s\S]*relintio-agent[\s\S]*<\/dependencies>\n<\/project>/);
});

test('an empty one-line dependencies element is opened out rather than broken', () => {
  const after = addPomDependency('<project>\n    <dependencies></dependencies>\n</project>\n', JAVA);

  assert.equal(after.status, 'added');
  assert.ok(
    after.contents.indexOf('<dependencies>') < after.contents.indexOf('<groupId>'),
    'the dependency was written outside the element it belongs in',
  );
  assert.match(after.contents, /<\/dependency>\n    <\/dependencies>/);
});

test('a pom that already declares the artifact is left alone', () => {
  const after = addPomDependency(POM, JAVA);
  assert.equal(addPomDependency(after.contents, JAVA).status, 'present');
});

test('a commented-out dependencies block is not treated as structure', () => {
  const commented = [
    '<project>',
    '    <!-- <dependencies><dependency/></dependencies> -->',
    '    <dependencies>',
    '    </dependencies>',
    '</project>',
    '',
  ].join('\n');

  const after = addPomDependency(commented, JAVA);
  assert.equal(after.status, 'added');
  assert.ok(after.contents.indexOf('com.relintio') > after.contents.indexOf('-->'));
});

test('pomDeclares reads the two elements Maven spells a coordinate with', () => {
  assert.equal(pomDeclares(POM, JAVA), false);
  assert.equal(pomDeclares(addPomDependency(POM, JAVA).contents, JAVA), true);
});

// ── Gradle ─────────────────────────────────────────────────────────────────

test('adds to the top-level dependencies block, not to buildscript', () => {
  const before = [
    'buildscript {',
    '    dependencies {',
    '        classpath "com.android.tools.build:gradle:8.5.0"',
    '    }',
    '}',
    '',
    'dependencies {',
    '    implementation "org.springframework.boot:spring-boot-starter-web:3.3.0"',
    '}',
    '',
  ].join('\n');

  const after = addGradleDependency(before, 'com.relintio:relintio-agent:0.2.2');

  assert.equal(after.status, 'added');
  assert.ok(
    after.contents.indexOf('com.relintio') > after.contents.indexOf('spring-boot-starter-web'),
    'the dependency landed in the buildscript block',
  );
  // The quote style is the author's, taken from the entries already there.
  assert.match(after.contents, /    implementation "com\.relintio:relintio-agent:0\.2\.2"/);
});

test('a Kotlin build file gets the call form', () => {
  const before = 'dependencies {\n    implementation("io.ktor:ktor-server-core:2.3.12")\n}\n';
  const after = addGradleDependency(before, 'com.relintio:relintio-agent:0.2.2', { kotlin: true });

  assert.match(after.contents, /    implementation\("com\.relintio:relintio-agent:0\.2\.2"\)/);
});

test('a build file that already has the module is left alone whatever the version', () => {
  const before = "dependencies {\n    implementation 'com.relintio:relintio-agent:0.1.7'\n}\n";
  assert.equal(
    addGradleDependency(before, 'com.relintio:relintio-agent:0.2.2').status,
    'present',
  );
});

test('refuses a build file with no top-level dependencies block', () => {
  const result = addGradleDependency('plugins {\n    id "java"\n}\n', 'com.relintio:relintio-agent:0.2.2');
  assert.equal(result.status, 'unsupported');
});
