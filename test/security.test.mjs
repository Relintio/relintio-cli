import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findNodeEntry, wireExpress, commitWiring } from '../src/wire.mjs';
import { verifyLicense } from '../src/verify.mjs';
import { run } from '../src/run.mjs';

test('findNodeEntry and wireExpress refuse package.json main paths escaping project root', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'relintio-cli-sec-'));
  const project = path.join(parent, 'app');
  fs.mkdirSync(project);

  const outsideFile = path.join(parent, 'outside.js');
  fs.writeFileSync(outsideFile, "const express = require('express');\nconst app = express();\n", 'utf8');
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'x', main: '../outside.js' }), 'utf8');

  assert.equal(findNodeEntry(project), null);

  const res = wireExpress(project, '../outside.js');
  assert.equal(res.applied, false);
  assert.throws(() => commitWiring(project, { entry: '../outside.js', contents: 'pwned' }));

  fs.rmSync(parent, { recursive: true, force: true });
});

test('verifyLicense refuses cleartext remote HTTP and non-HTTP schemes, allows https and localhost http', async () => {
  let called = 0;
  const mockFetch = async () => {
    called++;
    return { status: 200, json: async () => ({ status: 'success', payload: {} }) };
  };

  const remoteHttp = await verifyLicense({
    licenseKey: 'UP_LIVE_TESTKEY123456',
    apiUrl: 'http://evil.example.com/v1',
    fetchImpl: mockFetch,
  });
  assert.equal(remoteHttp.ok, false);
  assert.equal(remoteHttp.code, 'insecure-url');
  assert.equal(called, 0);

  const fileUrl = await verifyLicense({
    licenseKey: 'UP_LIVE_TESTKEY123456',
    apiUrl: 'file:///etc/passwd',
    fetchImpl: mockFetch,
  });
  assert.equal(fileUrl.ok, false);
  assert.equal(fileUrl.code, 'insecure-url');
  assert.equal(called, 0);

  const localHttp = await verifyLicense({
    licenseKey: 'UP_LIVE_TESTKEY123456',
    apiUrl: 'http://127.0.0.1:8000/api',
    fetchImpl: mockFetch,
  });
  assert.equal(localHttp.ok, true);
  assert.equal(called, 1);
});

test('run refuses shell metacharacters in argv', async () => {
  const res = await run(['npm', 'install', '@relintio/agent;whoami']);
  assert.equal(res.code, -1);
  assert.ok(res.error);
});
