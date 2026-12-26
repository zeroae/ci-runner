'use strict';
// Removing old versions of the patched runner: publish.sh against aws-emulator's
// S3. S3 dates an object itself, so a test moves publish.sh's clock instead.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip, startEmulator } = require('../../test/aws-emulator.js');
const { runnerBucket } = require('./runner-bucket.js');

const A = '2.339.1-aaaaaaaaaaaa';
const B = '2.340.0-bbbbbbbbbbbb';
const C = '2.341.0-cccccccccccc';
const D = '2.342.0-dddddddddddd';
const E = '2.343.0-eeeeeeeeeeee';

function ok(r) {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

let aws;
before(async () => { if (!skip) aws = await startEmulator(); });
after(() => aws?.stop());

// The versions that still have a file.
const left = async (b) => [...new Set((await b.keys()).map((k) => k.match(/^versions\/([^/]+)\//)?.[1]).filter(Boolean))].sort();
const cleanAfter = (b, days) => b.publishWith({ NOW: `+${days} days` }, 'clean');

describe('removing old versions', { skip, concurrency: 4 }, () => {
  test('after 90 days a version goes, but never the live one, the one live before it, or the candidate', async () => {
    const b = await runnerBucket(aws);
    await b.published(A, B, C, D);
    await b.put(`versions/${E}/task.tar.gz`, 'an upload that stopped halfway');
    await b.put('candidate', `${D}\n`);
    // Rolled back from C to A: by the dates of publication, nothing is before A.
    for (const v of [A, C, A]) ok(await b.publish('live', v));

    ok(await cleanAfter(b, 89));
    assert.deepEqual(await left(b), [A, B, C, D, E]);
    const said = ok(await cleanAfter(b, 91));
    assert.deepEqual(await left(b), [A, C, D]);
    assert.deepEqual(said.trim().split('\n').sort(), [`removed ${B}`, `removed ${E}`]);
    assert.equal(await b.read(`versions/${C}/task.tar.gz`), `task of ${C}`);

    await b.remove('candidate');
    ok(await cleanAfter(b, 91));
    assert.deepEqual(await left(b), [A, C]);
  });

  test('versions from before there was an arm64 archive are listed, go live again and are removed like the others', async () => {
    const b = await runnerBucket(aws);
    await b.publishedForX64(A, B);
    await b.published(C);
    for (const v of [B, C]) ok(await b.publish('live', v));
    ok(await b.publish('candidate', B));
    assert.match(ok(await b.publish('list')), new RegExp(`^${A} \\S+\n${B} \\S+ candidate\n${C} \\S+ live\n$`));

    ok(await b.publish('live', B));
    assert.equal(await b.read('live'), `${B}\n`);
    assert.match(ok(await b.publish('list')), new RegExp(`^${A} \\S+\n${B} \\S+ live candidate\n${C} \\S+ refused\n$`));

    assert.equal(ok(await cleanAfter(b, 91)), `removed ${A}\n`);
    assert.deepEqual(await left(b), [B, C]);
    // And a version with an arm64 archive leaves none of it behind.
    await b.publishedForX64(D);
    for (const v of [C, B, D]) ok(await b.publish('live', v));
    assert.equal(ok(await cleanAfter(b, 91)), `removed ${C}\n`);
    assert.deepEqual(await left(b), [B, D]);
  });

  test('a refused version stays refused once it is removed', async () => {
    const b = await runnerBucket(aws);
    await b.published(A, B, C);
    for (const v of [C, A, B]) ok(await b.publish('live', v));
    ok(await cleanAfter(b, 91));
    assert.deepEqual(await left(b), [A, B]);
    ok(await b.publish('refused', C));
    assert.match(ok(await b.publish('list')), new RegExp(`^${C} removed refused$`, 'm'));
  });

  test('nothing is removed when what must stay can\'t be read', async () => {
    const b = await runnerBucket(aws);
    await b.published(A, B, C);
    await b.put('candidate', `${C}\n`);
    ok(await b.publish('live', A));
    ok(await b.publish('live', B));
    const late = { NOW: '+91 days' };
    const nothing = async (r, why) => {
      assert.notEqual(r.status, 0, why);
      assert.match(r.stderr, /nothing was removed/, why);
      assert.deepEqual(await left(b), [A, B, C], why);
    };
    for (const what of ['*list-objects-v2*', '*--key live*', '*s3://*/record/*', '*s3://*/candidate*']) {
      await nothing(await b.publishRefusing(what, ['clean'], late), what);
    }
    await b.put('candidate', 'not a version\n');
    await nothing(await cleanAfter(b, 91), 'a candidate that names no version');
    await b.remove('candidate');
    await b.put('live', `${C}\n`);
    await nothing(await cleanAfter(b, 91), 'a live version the record misses');
    await b.remove('live');
    await nothing(await cleanAfter(b, 91), 'no live version');
  });

  test('nothing is removed before there is a record, since what was live before is unknown', async () => {
    const b = await runnerBucket(aws);
    await b.published(A, B);
    await b.put('live', `${B}\n`);
    const r = await cleanAfter(b, 91);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /nothing was removed/);
    assert.deepEqual(await left(b), [A, B]);
  });

  test('a removal that stops halfway leaves no version that looks whole, and the next one finishes it', async () => {
    const b = await runnerBucket(aws);
    await b.published(A, B, C);
    for (const v of [B, C]) ok(await b.publish('live', v));
    assert.notEqual((await b.publishRefusing('*s3 rm*', ['clean'], { NOW: '+91 days' })).status, 0);
    assert.notEqual((await b.publish('live', A)).status, 0);
    ok(await cleanAfter(b, 91));
    assert.deepEqual(await left(b), [B, C]);
  });
});
