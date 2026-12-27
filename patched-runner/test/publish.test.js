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
const FILES = ['release.json', 'task.tar.gz', 'task-arm64.tar.gz', 'launcher.tar.gz'];
function built(version, files = FILES) {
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

const pointers = () => ['live', 'candidate'].map((key) => (s3('list-objects-v2', '--prefix', key).Contents ? read(key) : undefined));

test('publishing uploads all four files and moves no pointer; a published version is made live by name, and an earlier one again', { skip }, () => {
  const first = publish('publish', built('2.339.1-aaaaaaaaaaaa'));
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^published: 2\.339\.1-aaaaaaaaaaaa$/m);
  assert.deepEqual(pointers(), [undefined, undefined]);
  for (const f of FILES) assert.equal(read(`versions/2.339.1-aaaaaaaaaaaa/${f}`), `${f} of 2.339.1-aaaaaaaaaaaa`);

  assert.equal(publish('publish', built('2.340.0-bbbbbbbbbbbb')).status, 0);
  assert.equal(publish('live', '2.340.0-bbbbbbbbbbbb').status, 0);
  assert.equal(read('live'), '2.340.0-bbbbbbbbbbbb\n');
  assert.equal(publish('live', '2.339.1-aaaaaaaaaaaa').status, 0);
  assert.equal(read('live'), '2.339.1-aaaaaaaaaaaa\n');
  const list = publish('list').stdout;
  assert.match(list, /2\.339\.1-aaaaaaaaaaaa .*live\n/);
  assert.match(list, /2\.340\.0-bbbbbbbbbbbb (?!.*live)/);
});

test('a published version is named the candidate and cleared again, and the live version stays', { skip }, () => {
  const named = publish('candidate', '2.340.0-bbbbbbbbbbbb');
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(pointers(), ['2.339.1-aaaaaaaaaaaa\n', '2.340.0-bbbbbbbbbbbb\n']);
  assert.match(publish('list').stdout, /2\.339\.1-aaaaaaaaaaaa \S+ live\n2\.340\.0-bbbbbbbbbbbb \S+ candidate refused\n/);
  // Clearing it twice is no error: whoever cleans up need not know.
  for (let i = 0; i < 2; i++) {
    const r = publish('clear-candidate');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(pointers(), ['2.339.1-aaaaaaaaaaaa\n', undefined]);
  }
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
  assert.notEqual(publish('publish', built(version, ['release.json', 'task.tar.gz'])).status, 0);
  assert.equal(read('live'), live);
  const r = publish('publish', built(version));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /aws .*s3 rm .*2\.342\.0-dddddddddddd/);
  for (const pointer of ['live', 'candidate']) assert.notEqual(publish(pointer, version).status, 0);
  assert.deepEqual(pointers(), [live, undefined]);
});

test('a version that lacks one of its archives is never taken for published, whichever it is', { skip }, () => {
  const live = read('live');
  for (const [i, lacking] of ['task.tar.gz', 'task-arm64.tar.gz', 'launcher.tar.gz'].entries()) {
    const version = `2.345.${i}-dddddddddddd`;
    assert.notEqual(publish('publish', built(version, FILES.filter((f) => f !== lacking))).status, 0, lacking);
    assert.doesNotMatch(publish('list').stdout, new RegExp(version), lacking);
    for (const pointer of ['live', 'candidate']) assert.notEqual(publish(pointer, version).status, 0, lacking);
  }
  assert.deepEqual(pointers(), [live, undefined]);
});

test('a build without the record of its release is not published', { skip }, () => {
  const before = s3('list-objects-v2').Contents.length;
  assert.notEqual(publish('publish', built('2.343.0-ffffffffffff', FILES.slice(1))).status, 0);
  assert.equal(s3('list-objects-v2').Contents.length, before);
});

test('the update replaces an upload that stopped halfway, and leaves a published version as it is', { skip }, () => {
  const version = '2.344.0-abcdefabcdef';
  assert.notEqual(publish('publish', built(version, ['release.json', 'task.tar.gz'])).status, 0);
  const whole = built(version);
  fs.writeFileSync(path.join(whole, 'task.tar.gz'), 'built again');
  const r = publish('publish', '--update', whole);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(`versions/${version}/task.tar.gz`), 'built again');

  const again = publish('publish', '--update', built(version));
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`${version} is already published`));
  assert.equal(read(`versions/${version}/task.tar.gz`), 'built again');
  // It uploads a folder that another job built, and builds nothing itself.
  assert.equal(publish('publish', '--update').status, 2);
});

test('a folder that isn\'t named after a version is refused before anything is uploaded', { skip }, () => {
  const before = s3('list-objects-v2').Contents.length;
  const r = publish('publish', built('patched-runner'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /'patched-runner' is no version/);
  assert.equal(s3('list-objects-v2').Contents.length, before);
});

test('a version that was never published can be neither live nor the candidate', { skip }, () => {
  const live = read('live');
  for (const v of ['2.999.0-eeeeeeeeeeee', '', '../live']) {
    for (const pointer of ['live', 'candidate']) assert.notEqual(publish(pointer, v).status, 0);
  }
  assert.deepEqual(pointers(), [live, undefined]);
});
