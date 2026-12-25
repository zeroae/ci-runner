'use strict';
// Rolling the patched runner back, the refused mark, and the record of what
// went live: publish.sh against aws-emulator's S3.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip, startEmulator } = require('../../test/aws-emulator.js');
const { runnerBucket } = require('./runner-bucket.js');

const OLD = '2.339.1-aaaaaaaaaaaa';
const MID = '2.340.0-bbbbbbbbbbbb';
const NEW = '2.341.0-cccccccccccc';

const NO = 3;

function ok(r) {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

let aws;
before(async () => { if (!skip) aws = await startEmulator(); });
after(() => aws?.stop());

describe('rolling back', { skip, concurrency: 4 }, () => {
  test('a rollback makes the earlier version live and refuses the one it leaves', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    ok(await b.publish('live', MID));
    ok(await b.publish('live', OLD));
    assert.equal(await b.read('live'), `${OLD}\n`);
    ok(await b.publish('refused', MID));
    assert.equal((await b.publish('refused', OLD)).status, NO);
    const list = ok(await b.publish('list'));
    assert.match(list, new RegExp(`^${MID} \\S+ refused$`, 'm'));
    assert.match(list, new RegExp(`^${OLD} \\S+ live$`, 'm'));
  });

  test('the mark is on that exact version: the same release with another patch, or another release with the same one, is not refused', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    ok(await b.publish('live', MID));
    ok(await b.publish('live', OLD));
    for (const v of ['2.340.0-dddddddddddd', '2.342.0-bbbbbbbbbbbb']) {
      assert.equal((await b.publish('refused', v)).status, NO, v);
    }
  });

  test('moving forward refuses nothing, and making a refused version live by hand accepts it again', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    ok(await b.publish('live', OLD));
    ok(await b.publish('live', MID));
    assert.equal((await b.publish('refused', OLD)).status, NO);
    ok(await b.publish('live', OLD));
    ok(await b.publish('refused', MID));
    ok(await b.publish('live', MID));
    assert.equal((await b.publish('refused', MID)).status, NO);
    assert.equal((await b.publish('refused', OLD)).status, NO);
    assert.equal(await b.read('live'), `${MID}\n`);
  });

  test('the update can\'t make a refused version live, and its own move back refuses nothing', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID, NEW);
    ok(await b.publish('live', MID));
    ok(await b.publish('live', OLD));
    const r = await b.publish('live', '--update', MID);
    assert.equal(r.status, NO);
    assert.match(r.stderr, new RegExp(`${MID} is refused`));
    assert.equal(await b.read('live'), `${OLD}\n`);
    ok(await b.publish('refused', MID));

    ok(await b.publish('live', '--update', NEW));
    ok(await b.publish('live', '--update', OLD));
    assert.equal(await b.read('live'), `${OLD}\n`);
    assert.equal((await b.publish('refused', NEW)).status, NO);
  });

  test('a live version that changes in the middle is not overwritten', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID, NEW);
    ok(await b.publish('live', MID));
    const r = await b.publishOvertaken(OLD, ['live', '--update', NEW]);
    assert.ok(![0, NO].includes(r.status));
    assert.match(r.stderr, new RegExp(`${NEW} was not made live`));
    assert.equal(await b.read('live'), `${OLD}\n`);
  });

  test('whether a version is refused can\'t be told without a version\'s name, or when the bucket can\'t be read', async () => {
    const b = await runnerBucket(aws);
    const unknown = (r) => assert.ok(![0, NO].includes(r.status), `${r.status}: ${r.stdout}${r.stderr}`);
    unknown(await b.publish('refused', 'live'));
    unknown(await b.publish('refused'));
    unknown(await b.publishWith({ RUNNER_BUCKET: 'ci-runner-runners-of-nobody' }, 'refused', MID));
  });
});

describe('the record', { skip, concurrency: 4 }, () => {
  // Every entry as the command prints it, without the times, which are checked here.
  async function record(b) {
    return ok(await b.publish('record')).split('\n').filter(Boolean).map((line) => {
      const [, at, rest] = line.match(/^(\S+) (.*)$/);
      assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.ok(Math.abs(Date.parse(at) - Date.now()) < 300e3, at);
      return rest;
    });
  }

  test('each version that goes live adds an entry, and a rollback changes none before it', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    assert.deepEqual(await record(b), []);
    ok(await b.publish('live', OLD));
    const first = await b.read('record/000001');
    ok(await b.publish('live', MID));
    ok(await b.publish('live', MID));
    ok(await b.publish('live', OLD));
    assert.deepEqual(await record(b), [
      `${OLD} replaced=none by=person helped=yes`,
      `${MID} replaced=${OLD} by=person helped=yes`,
      `${OLD} replaced=${MID} by=person helped=yes`,
    ]);
    assert.equal(await b.read('record/000001'), first);
  });

  test('a pointer from before the record is named by the first entry as the version replaced', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    await b.put('live', `${OLD}\n`);
    ok(await b.publish('live', OLD));
    assert.deepEqual(await record(b), []);
    ok(await b.publish('live', MID));
    assert.deepEqual(await record(b), [`${MID} replaced=${OLD} by=person helped=yes`]);
  });

  test('a version the update put live needed help only if our own files changed', async () => {
    const b = await runnerBucket(aws);
    const next = '2.341.0-bbbbbbbbbbbb';
    await b.published(OLD, MID, next);
    ok(await b.publish('live', OLD));
    ok(await b.publish('live', '--update', MID));
    ok(await b.publish('live', '--update', next));
    assert.deepEqual((await record(b)).slice(1), [
      `${MID} replaced=${OLD} by=update helped=yes`,
      `${next} replaced=${MID} by=update helped=no`,
    ]);
  });

  test('an entry that couldn\'t be written is added by the next command, as it was', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID, NEW);
    await b.put('live', `${OLD}\n`);
    const r = await b.publishRefusing('*put-object*record/*', ['live', '--update', MID]);
    assert.ok(![0, NO].includes(r.status));
    assert.match(r.stderr, new RegExp(`${MID} is live, but the record misses it`));
    assert.equal(await b.read('live'), `${MID}\n`);
    ok(await b.publish('live', NEW));
    assert.deepEqual(await record(b), [
      `${MID} replaced=${OLD} by=update helped=yes`,
      `${NEW} replaced=${MID} by=person helped=yes`,
    ]);
  });

  test('a record that can\'t be read stops the change before anything is written', async () => {
    const b = await runnerBucket(aws);
    await b.published(OLD, MID);
    ok(await b.publish('live', MID));
    const before = await b.keys();
    assert.notEqual((await b.publishRefusing('*s3://*/record/*', ['live', OLD])).status, 0);
    assert.equal(await b.read('live'), `${MID}\n`);
    assert.deepEqual(await b.keys(), before);
    assert.notEqual((await b.publishRefusing('*s3://*/record/*', ['record'])).status, 0);
  });
});
