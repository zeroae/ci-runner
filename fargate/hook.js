'use strict';
// The container hook of an ordinary Fargate job: GitHub's runner calls it in
// place of Docker, only for a job that asks for a container, with a request on
// its input. There is no Docker here, so it refuses, and says what to change in
// `runs-on`. A service job has a hook of its own (patched-runner/hook.js).
//
// The build puts this file into the two Fargate task definitions, whose start
// command writes it to disk. The request holds the job's secrets: show none of it.

// Where service jobs run, so where the service label helps. #97 adds 'arm64'.
const SERVICE_JOBS = ['x64'];

const NO_DOCKER = 'needs Docker, which a Fargate runner doesn\'t have. Use ci-spot or ci-ondemand instead.';

function refusal(command, args) {
  if (command === 'run_container_step') return `A Docker action ${NO_DOCKER}`;
  // Any other command than prepare_job is a step of a container: job. Such a step
  // runs even though the job was refused, if it has `if: always()`.
  if (command !== 'prepare_job' || args.container) return `container: ${NO_DOCKER}`;
  // The architecture of the runner's own node, so the task's.
  if (SERVICE_JOBS.includes(process.arch)) return 'services: need one more label on Fargate. Add ci-services to runs-on.';
  return `services: don't work on Fargate with ${process.arch} yet. Use ci-spot or ci-ondemand instead.`;
}

let input = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => { input += chunk; }).on('end', () => {
  const { command, args } = JSON.parse(input);
  // The runner calls this at the end of a job it refused, too.
  if (command === 'cleanup_job') return;
  // The runner shows such a line on the job's page.
  console.log(`::error::${refusal(command, args)}`);
  process.exitCode = 1;
});
