'use strict';
// publish.sh against aws-emulator's S3: what each command leaves in the bucket.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skip, startEmulator } = require('../../test/aws-emulator.js');

const BUCKET = 'ci-runner-runners-000000000000';
let aws;
let env;
before(async () => {
  if (skip) return;
  aws = await startEmulator();
  env = { PATH: process.env.PATH, HOME: os.tmpdir(), ...aws.cliEnv, RUNNER_BUCKET: BUCKET, PROFILE: '', REGION: 'us-east-1' };
  s3('create-bucket');
});
after(() => aws?.stop());

function s3(op, ...args) {
  const r = spawnSync('aws', ['s3api', op, '--bucket', BUCKET, '--output', 'json', ...args], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout && JSON.parse(r.stdout);
}
function read(key) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's3-')), 'object');
  s3('get-object', '--key', key, file);
  return fs.readFileSync(file, 'utf8');
}
const publish = (...args) => spawnSync(path.join(__dirname, '..', 'publish.sh'), args, { env, encoding: 'utf8' });

// A built version, as build.sh leaves it.
function built(version, files = ['task.tar.gz', 'launcher.tar.gz']) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'built-')), version);
  fs.mkdirSync(dir);
  for (const f of files) fs.writeFileSync(path.join(dir, f), `${f} of ${version}`);
  return dir;
}

test('a bucket with nothing published lists nothing', { skip }, () => {
  const r = publish('list');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('publishing uploads both files and makes the version live; an earlier one is made live again by name', { skip }, () => {
  const first = publish('publish', built('2.339.1-aaaaaaaaaaaa'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(read('live'), '2.339.1-aaaaaaaaaaaa\n');
  assert.equal(read('versions/2.339.1-aaaaaaaaaaaa/launcher.tar.gz'), 'launcher.tar.gz of 2.339.1-aaaaaaaaaaaa');
  assert.equal(read('versions/2.339.1-aaaaaaaaaaaa/task.tar.gz'), 'task.tar.gz of 2.339.1-aaaaaaaaaaaa');

  assert.equal(publish('publish', built('2.340.0-bbbbbbbbbbbb')).status, 0);
  assert.equal(read('live'), '2.340.0-bbbbbbbbbbbb\n');

  assert.equal(publish('live', '2.339.1-aaaaaaaaaaaa').status, 0);
  assert.equal(read('live'), '2.339.1-aaaaaaaaaaaa\n');
  const list = publish('list').stdout;
  assert.match(list, /2\.339\.1-aaaaaaaaaaaa .*live\n/);
  assert.match(list, /2\.340\.0-bbbbbbbbbbbb (?!.*live)/);
});

test('publishing a version again is refused, and changes neither its files nor the live version', { skip }, () => {
  const version = '2.341.0-cccccccccccc';
  assert.equal(publish('publish', built(version)).status, 0);
  publish('live', '2.339.1-aaaaaaaaaaaa');
  const again = built(version);
  fs.writeFileSync(path.join(again, 'task.tar.gz'), 'other bytes');
  const r = publish('publish', again);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`${version} is already published`));
  assert.equal(read(`versions/${version}/task.tar.gz`), `task.tar.gz of ${version}`);
  assert.equal(read('live'), '2.339.1-aaaaaaaaaaaa\n');
});

test('an upload that stopped halfway is neither overwritten nor made live', { skip }, () => {
  const version = '2.342.0-dddddddddddd';
  const live = read('live');
  assert.notEqual(publish('publish', built(version, ['task.tar.gz'])).status, 0);
  assert.equal(read('live'), live);
  const r = publish('publish', built(version));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /aws .*s3 rm .*2\.342\.0-dddddddddddd/);
  assert.notEqual(publish('live', version).status, 0);
  assert.equal(read('live'), live);
});

test('a folder that isn\'t named after a version is refused before anything is uploaded', { skip }, () => {
  const before = s3('list-objects-v2').Contents.length;
  const r = publish('publish', built('patched-runner'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /'patched-runner' is no version/);
  assert.equal(s3('list-objects-v2').Contents.length, before);
});

test('a version that was never published can\'t be made live', { skip }, () => {
  const live = read('live');
  for (const v of ['2.999.0-eeeeeeeeeeee', '', '../live']) {
    const r = publish('live', v);
    assert.notEqual(r.status, 0);
    assert.equal(read('live'), live);
  }
});
