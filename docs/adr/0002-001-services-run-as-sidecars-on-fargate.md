# On Fargate, a job's services run as sidecars in its own task

Status: Proposed

A job on a Fargate capacity may declare `services:`. Its steps and its service containers run in one Fargate task, so a step reaches a service on `localhost` and can share a named volume with it. There is still no Docker daemon: `container:` jobs, Docker actions and `docker` commands stay on the EC2 capacities. A setting Fargate can't honour, or that we don't support yet, fails the job during setup with a message that names it; it is never ignored.

Each such job gets its own CloudFormation stack, holding its task definition and its secret. The stack is the safest way to clean up: CloudFormation removes everything together, whether the launch failed halfway or the job ended.

## Considered Options

- **No services on Fargate** ([0001](0001-fargate-capacities-have-no-docker.md)): what we do today. It makes a job that needs only a database wait for an EC2 machine. This ADR replaces 0001, which is deleted with the change that builds this.
- **Services in a second Fargate task**: they would have their own IP address and could not share a volume with the job.
- **A rootless Docker daemon, or a remote builder**: a moving part in every job, for Docker features these jobs don't use.
- **Creating each job's task definition and secret directly**: it would save most of the 10 s a stack takes to create, but the launcher would have to undo a half-finished launch itself.

## Consequences

All containers of a task share one set of ports, so two services can't listen on the same port. The Docker socket, host folders and privileged mode can't be offered. Creating the stack adds about 10 s to a job's start (median 9.6 s over the prototype's 60 stacks). Service `env:` values are written to the secret after the stack exists, never into its template, which can be read in AWS. Only the sweeper deletes job stacks, once their task has stopped, so a stack and its secret outlast the job by about 10 minutes.
