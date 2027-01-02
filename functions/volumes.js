'use strict';
// The signed attempt is also how a volume broker can find the task without
// accepting a task, disk or history name from a job.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const { readerChange, releaseReader, refreshHistory } = require('./readers.js');

const RETENTION_MS = 7 * 86400e3;
const positive = (n) => Number.isSafeInteger(n) && n > 0;

function attemptKey({ repository_id, run_id, run_attempt, check_run_id }) {
  const ids = [repository_id, run_id, run_attempt, check_run_id];
  if (ids.every((s) => typeof s === 'string' && /^[1-9]\d*$/.test(s) && positive(Number(s)))) {
    return 'attempt/' + ids.join('/');
  }
}

// A check run is identified by its own URL. Never assume its id equals the
// workflow job id, even on runs where GitHub gives them the same number.
function matchesJob(row, job) {
  return job.id === row.job_id && job.run_id === Number(row.run_id) && job.run_attempt === Number(row.run_attempt)
    && job.head_sha === row.head_sha && job.runner_id === row.runner_id && job.runner_name === row.runner_name
    && job.check_run_url === `https://api.github.com/repos/${row.repo}/check-runs/${row.check_run_id}`;
}

// The launcher, broker and publisher each fetch their own GitHub evidence.
function matchesWorkflow(row, branch, repo, run) {
  return repo?.id === Number(row.repository_id) && repo.full_name === row.repo && repo.default_branch === branch
    && repo.private === true && repo.visibility === 'private'
    && run?.id === Number(row.run_id) && run.run_attempt === Number(row.run_attempt) && run.head_sha === row.head_sha
    && run.event === 'push' && run.head_branch === branch && run.repository?.id === repo.id
    && run.repository.full_name === row.repo && run.repository.private === true;
}

function destinationOf(row, queued, assignment, marker, { repository, run }) {
  const branch = queued.default_branch;
  const ref = 'refs/heads/' + branch;
  // Check the payload's full ref too. A tag can have the default branch's
  // name, and a deletion can run in the context of the default branch.
  if (!branch || typeof branch !== 'string' || branch !== assignment.default_branch || branch !== queued.head_branch
    || assignment.event_name !== 'push' || assignment.ref !== ref || assignment.event_ref !== ref
    || assignment.after !== row.head_sha) return null;
  if (!matchesWorkflow(row, branch, repository, run)) return null;
  if (typeof run.path !== 'string' || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(run.path)
    || assignment.workflow_ref !== `${row.repo}/${run.path}@${ref}`
    || typeof assignment.job !== 'string' || !/^[A-Za-z_][\w-]*$/.test(assignment.job)) return null;

  // Include the caller path without the repository name. A rename, a matrix
  // variation and a change of capacity or disk size all keep this key.
  const scope = [ref, row.arch, run.path, assignment.job, marker.id];
  const hash = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  return `history/${row.repository_id}/${hash}`;
}

// Both lookups go directly to the base table. A stale read of an attempt
// could authorize a task that has already been replaced.
async function readVolume(catalog, table, pk, ms) {
  try {
    return (await catalog.get({ TableName: table, Key: { pk }, ConsistentRead: true }, ms)).Item;
  } catch {
    throw new Error('The volume catalog could not be read.');
  }
}

// The published pointer and a pending save are different records. A failed
// lookup is never authority to remove either one.
async function snapshotState(ec2, { snapshot, sizeInGiB }, ms) {
  try {
    const { Snapshots, NextToken } = await ec2.describeSnapshots({ OwnerIds: ['self'], SnapshotIds: [snapshot] }, ms);
    const disk = Snapshots?.[0];
    if (!NextToken && Array.isArray(Snapshots) && Snapshots.length === 1 && disk.SnapshotId === snapshot && disk.State === 'completed'
      && disk.Encrypted === true && disk.VolumeSize === sizeInGiB && disk.StorageTier !== 'archive') return 'ready';
  } catch (error) {
    if (error.name === 'InvalidSnapshot.NotFound') return 'missing';
  }
  return 'unavailable';
}

async function volumeLaunch({ catalog, table, ec2, launch, assignment, marker, job, family, now, sleep, canRetry, skipSave }) {
  const { queued, runnerId, name, arch, request, callMs } = launch;
  const evidence = queued.volume;
  const pk = attemptKey(assignment);
  if (!pk || queued.arch !== arch || !positive(evidence.repository_id) || !positive(queued.run_id) || !positive(evidence.run_attempt)
    || !positive(queued.job_id) || !positive(runnerId) || !positive(queued.installation_id)
    || assignment.repository !== queued.repo || assignment.repository_id !== String(evidence.repository_id)
    || assignment.run_id !== String(queued.run_id) || assignment.run_attempt !== String(evidence.run_attempt)
    || assignment.check_run_id !== evidence.check_run_id || assignment.sha !== queued.head_sha
    || !/^[0-9a-f]{40}$/.test(assignment.sha)) return;

  const row = {
    pk, repository_id: assignment.repository_id, repo: queued.repo, installation_id: queued.installation_id,
    run_id: assignment.run_id, run_attempt: assignment.run_attempt, job_id: queued.job_id,
    check_run_id: assignment.check_run_id, head_sha: assignment.sha, arch,
    runner_id: runnerId, runner_name: name, cluster: request.cluster, family, created: now(),
  };
  if (!matchesJob(row, job)) return;
  const github = await launch.readWorkflow(callMs()).catch(() => ({}));
  const destination = job.head_branch === evidence.default_branch ? destinationOf(row, evidence, assignment, marker, github) : null;
  const eligible = !!destination;
  const save = eligible && marker.env?.SAVE !== 'false';
  if (save && !marker.oidc) {
    throw new Error('To save this workspace, grant id-token: write to the job or set SAVE to false on the volume marker.');
  }
  Object.assign(row, {
    eligible, save, destination,
    ...(eligible && { event_name: 'push', ref: assignment.ref, default_branch: evidence.default_branch }),
    task: null, state: 'launching', revision: 0,
  });

  // A busy reader set says nothing about whether a generation changed.
  // Retry only confirmed contention on selection. Refresh, recording
  // takeover and release are idempotent, so a lost reply is safe there.
  async function retry(operation, selecting = false) {
    for (const delay of [50, 150, 0]) {
      try {
        return await operation(callMs());
      } catch (error) {
        const reasons = error.CancellationReasons?.filter((r) => r.Code !== 'None');
        const conflict = error.name === 'TransactionConflictException' || (error.name === 'TransactionCanceledException'
          && reasons?.length && reasons.every((r) => r.Code === 'TransactionConflict'));
        if ((selecting || error.name === 'TransactionCanceledException') && !conflict) throw error;
        if (!delay || !canRetry() || error.name === 'ConditionalCheckFailedException') throw error;
        await sleep(delay);
        if (!canRetry()) throw error;
      }
    }
  }

  // A new runner cannot take over an attempt. Once active, the broker
  // claims it by changing state with the same runner, revision and task.
  // Retrying the launch may never overwrite that claim.
  let recording = true;
  async function write(Item, condition, selecting = false) {
    if (!recording) return true;
    try {
      const put = { TableName: table, Item, ...condition };
      if (selecting) {
        const { generation, source } = Item;
        const check = {
          TableName: table, Key: { pk: destination },
          ConditionExpression: '#generation = :generation AND #snapshot = :snapshot AND sizeInGiB = :size AND expiresAt > :now',
          ExpressionAttributeNames: { '#generation': 'generation', '#snapshot': 'snapshot' },
          ExpressionAttributeValues: { ':generation': generation, ':snapshot': source.snapshot, ':size': source.sizeInGiB },
        };
        await retry((ms) => {
          check.ExpressionAttributeValues[':now'] = now();
          return catalog.transactWrite({ TransactItems: [
            { ConditionCheck: check }, { Put: put }, { Update: readerChange(table, source.snapshot, name, true) },
          ] }, ms);
        }, true);
      } else {
        await catalog.put(put, callMs());
      }
    } catch (error) {
      // The SDK might have repeated a successful conditional write after
      // losing its reply. Only the exact intended record proves success.
      const optional = !eligible && error.name !== 'ConditionalCheckFailedException';
      const current = await readVolume(catalog, table, pk, callMs()).catch((e) => {
        if (!optional) throw e;
      });
      // An ineligible launch needs no catalog authority. Keep checking
      // GitHub even when we cannot record it. Never ignore a competing row.
      if (optional && (!current || (Item !== row && isDeepStrictEqual(current, row)))) {
        recording = false;
        return true;
      }
      if (!current && selecting && error.name === 'TransactionCanceledException') return false;
      if (!isDeepStrictEqual(current, Item)) throw new Error('The volume launch could not be confirmed.');
    }
    return true;
  }

  // A confirmed restore can outlive the old expiry before the next sweep.
  // Apply only its original deadline. A sweep can already have applied it
  // and removed the guard between reads, so check history again either way.
  async function history(observedAt) {
    const read = (key) => readVolume(catalog, table, key, callMs());
    const head = await read(destination);
    if (!head?.snapshot || !(head.expiresAt <= observedAt)) return head;
    const guard = await read('readers/' + head.snapshot);
    if (guard?.destination === destination && guard.generation === head.generation && guard.expiresAt > observedAt) {
      const change = refreshHistory(table, { ...guard, snapshot: head.snapshot }, guard.expiresAt);
      await retry((ms) => catalog.update(change, ms)).catch((error) => {
        if (error.name !== 'ConditionalCheckFailedException') throw error;
      });
    }
    return read(destination);
  }

  function disableSave(reason) {
    if (save) skipSave(pk, reason);
    row.save = false;
  }

  // Selection is the transaction, not the earlier read. If a publisher or
  // cleanup got there first, try the current publication once, then go cold.
  for (let tries = 0; ; tries++) {
    const observedAt = now();
    let head;
    if (eligible) {
      // An unreadable destination is not the empty generation. Without a
      // binding the job gets a fresh disk and cannot request a save.
      try { head = await history(observedAt); } catch {
        disableSave('history_unavailable');
        return;
      }
    }
    row.generation = head?.generation ?? null;
    row.source = null;
    // A cold disk may be smaller than a publication we couldn't verify.
    // Withhold the broker's authority as well as the worker's save hook.
    if (tries >= 2 || (head && !positive(row.generation))) {
      disableSave(tries >= 2 ? 'selection_exhausted' : 'history_unavailable');
    } else if (head?.snapshot && head.expiresAt <= observedAt) {
      // A reader selected before expiry may still be restoring. Publication
      // must check for confirmation on either record, even at this generation.
      if (save) row.expired = { snapshot: head.snapshot, at: observedAt };
    } else if (head?.snapshot) {
      const state = positive(head.sizeInGiB) && head.expiresAt > observedAt && await snapshotState(ec2, head, callMs());
      if (state === 'ready') {
        row.source = { destination, generation: row.generation, snapshot: head.snapshot, sizeInGiB: head.sizeInGiB };
        if (head.repo && head.repo !== row.repo) row.source.rename = { from: head.repo, to: row.repo };
      } else if (state !== 'missing') disableSave('snapshot_unverified');
    }
    if (await write(row, { ConditionExpression: 'attribute_not_exists(pk)' }, !!row.source)) break;
  }
  async function move(state, task, source = row.source) {
    const bound = { ...row, task, state, source, revision: row.revision + 1 };
    await write(bound, {
      ConditionExpression: 'runner_id = :runner AND #state = :state AND #revision = :revision AND #task = :task',
      ExpressionAttributeNames: { '#state': 'state', '#revision': 'revision', '#task': 'task' },
      ExpressionAttributeValues: { ':runner': row.runner_id, ':state': row.state, ':revision': row.revision, ':task': row.task },
    });
    Object.assign(row, bound);
  }

  async function refresh(source) {
    const { destination, generation, snapshot } = source;
    const expiry = now() + RETENTION_MS;
    try {
      await retry((ms) => catalog.update(refreshHistory(table, source, expiry), ms));
    } catch (error) {
      // Another reader refreshed it, or publication moved on.
      if (error.name === 'ConditionalCheckFailedException') return;
      const current = await readVolume(catalog, table, destination, callMs()).catch(() => null);
      if (current && (current.snapshot !== snapshot || current.expiresAt >= expiry)) return;

      // The attempt may already belong to the broker. Leave the latest
      // confirmed takeover with the reader set for the sweeper to replay.
      const record = {
        TableName: table, Key: { pk: 'readers/' + snapshot },
        ConditionExpression: 'contains(readers, :runner) AND (attribute_not_exists(expiresAt) OR expiresAt < :expiry)',
        UpdateExpression: 'SET #destination = :destination, #generation = :generation, expiresAt = :expiry',
        ExpressionAttributeNames: { '#destination': 'destination', '#generation': 'generation' },
        ExpressionAttributeValues: { ':destination': destination, ':generation': generation, ':expiry': expiry, ':runner': name },
      };
      await retry((ms) => catalog.transactWrite({ TransactItems: [{ Update: record }] }, ms));
      throw error;
    }
  }

  return {
    get source() { return row.source; },
    writer: row.save && row.pk,
    async release(restored) {
      if (restored) await refresh(row.source);
      await releaseReader(catalog, table, row.source.snapshot, name, retry);
    },
    async startColdIfMissing() {
      const source = row.source;
      if (!source || await snapshotState(ec2, source, callMs()) !== 'missing') return false;
      // There is no task left to read this snapshot. Keep generation for
      // conditional publication, even if another job has already replaced it.
      await move('launching', null, null);
      await releaseReader(catalog, table, source.snapshot, name, retry);
      return true;
    },
    matches: (current) => matchesJob(row, current) && (!eligible || current.head_branch === row.default_branch),
    bind: (task) => move(task ? 'active' : 'launching', task),
    end: () => move('ended', null),
  };
}

module.exports = { RETENTION_MS, volumeLaunch, attemptKey, matchesJob, matchesWorkflow, readVolume };
