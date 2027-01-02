STACK   ?= ci-runner
PROFILE ?= zeroae-code/ZAEPowerUserAccess
REGION  ?= us-east-1
ORG     ?= zeroae
AWS      = aws --profile $(PROFILE) --region $(REGION)
# The deploy bucket, made outside the stack (docs/runbook.md). Looked up only when used.
BUCKET  ?= $(STACK)-deploy-$(shell $(AWS) sts get-caller-identity --query Account --output text)

.PHONY: help test build validate deploy outputs hand-launch runners sweep canary-runs consumers runner-test runner-build runner-publish runner-update runner-candidate runner-candidate-clear runner-prove runner-proof-app runner-proof-app-clear runner-live runner-versions runner-record runner-clean
.DEFAULT_GOAL := help

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-22s %s\n", $$1, $$2}'
	@echo "  Layout and conventions: docs/stack.md; procedures: docs/runbook.md; traps: docs/traps.md"

test: ## Run the unit tests (node --test, no npm deps)
	node --test test/*.test.js

build: ## Inline functions/*.js into build/template.yaml and report its size
	node scripts/build-template.js

validate: build ## Ask CloudFormation to validate the built template (through the deploy bucket)
	$(AWS) s3 cp --only-show-errors build/template.yaml s3://$(BUCKET)/$(STACK)/validate.yaml
	$(AWS) cloudformation validate-template \
	  --template-url https://$(BUCKET).s3.$(REGION).amazonaws.com/$(STACK)/validate.yaml >/dev/null && echo valid

deploy: test build ## Create or update the stack ($(STACK)) through the deploy bucket
	$(AWS) cloudformation deploy --stack-name $(STACK) \
	  --template-file build/template.yaml --s3-bucket $(BUCKET) --s3-prefix $(STACK) \
	  --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset
	@$(MAKE) --no-print-directory outputs

outputs: ## Print the stack's outputs (setup URL, webhook URL, secret ARN)
	@$(AWS) cloudformation describe-stacks --stack-name $(STACK) \
	  --query 'Stacks[0].Outputs[].[OutputKey,OutputValue]' --output text

hand-launch: ## Launch one EC2 CI runner by hand of shape CAPACITY (ci-spot or ci-ondemand), SIZE and ARCH, all required, e.g. CAPACITY=ci-spot SIZE=ci-cpu-4 ARCH=x64 (needs gh with admin:org)
	STACK=$(STACK) PROFILE=$(PROFILE) REGION=$(REGION) CAPACITY=$(CAPACITY) SIZE=$(SIZE) ARCH=$(ARCH) scripts/hand-launch.sh

runners: ## List the stack's CI runner instances that are not terminated
	@$(AWS) ec2 describe-instances \
	  --filters Name=tag:ci-runner:stack,Values=$(STACK) \
	    Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down \
	  --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType,LaunchTime]' --output text

sweep: ## Run the sweeper now and list terminated instances, stopped tasks, removed registrations, deleted stacks and reclaimed disks
	@$(AWS) lambda invoke --function-name $(STACK)-sweeper /dev/stdout --query FunctionError --output text

canary-runs: ## List the canary repo's recent workflow runs (CI_RUNNER_CANARY_REPO, from .env)
	@test -f .env || { echo "no .env: run scripts/setup-github.sh first" >&2; exit 1; }
	@. ./.env && gh run list --repo $(ORG)/$$CI_RUNNER_CANARY_REPO --limit 10

consumers: ## List every job, in the runner group's repos, whose runs-on names a capacity (needs gh with admin:org)
	@ORG=$(ORG) scripts/consumers.sh

RUNNER = STACK=$(STACK) PROFILE=$(PROFILE) REGION=$(REGION) patched-runner/publish.sh

# The GitHub release to build, such as 2.339.1; empty is the newest. The recipes
# read it from the environment, as it can also be the JSON of `build.sh release`.
export RELEASE ?=

runner-test: ## Run the patched runner's tests, and GitHub's own suite with ours in it, for this machine's architecture only (needs Docker, about 4 minutes); RELEASE=2.339.1 for that release
	node --test patched-runner/test/*.test.js
	patched-runner/build.sh test "$$RELEASE"

runner-build: ## Build the patched runner for both architectures into build/patched-runner/<version> (needs Docker); RELEASE=2.339.1 for that release
	patched-runner/build.sh build "$$RELEASE"

# The release is looked up once, so that what was tested is what is published.
# No $(MAKE) here: `make -n` runs a line that has it, and would publish.
runner-publish: ## Test the patched runner for this machine's architecture only, then build it for both and publish it. Nobody uses it until it is the candidate or live; RELEASE=2.339.1 for that release
	node --test patched-runner/test/*.test.js
	RELEASE=$$(patched-runner/build.sh release "$$RELEASE") && export RELEASE \
	  && patched-runner/build.sh test "$$RELEASE" && $(RUNNER) publish

runner-update: ## Start the weekly update now, on main: to GitHub's newest release, or RELEASE=2.339.1 for that one
	gh workflow run patched-runner.yml --ref main -f release="$$RELEASE"

runner-candidate: ## Have the canary repo's service jobs try a published patched runner, e.g. VERSION=2.339.1-0123456789ab
	$(RUNNER) candidate $(VERSION)

runner-candidate-clear: ## Have the canary repo's service jobs use the live patched runner again
	$(RUNNER) clear-candidate

# Without a version, the workflow would run a whole update.
runner-prove: ## Start the workflow that proves the candidate, VERSION, with the canary repo's service job
	@test -n "$(VERSION)" || { echo "give the version to prove: make runner-prove VERSION=<version>" >&2; exit 1; }
	gh workflow run patched-runner.yml --ref main -f version=$(VERSION)

runner-proof-app: ## Create the GitHub App that the proof needs, once: run it, do what it says in the browser, and run it again
	@test -f .env || { echo "no .env: run scripts/setup-github.sh first" >&2; exit 1; }
	@. ./.env && export CI_RUNNER_CANARY_REPO && PROFILE=$(PROFILE) REGION=$(REGION) patched-runner/proof-app.js

runner-proof-app-clear: ## Give up on creating that App: delete its temporary stack, and the key if it has one
	PROFILE=$(PROFILE) REGION=$(REGION) patched-runner/proof-app.js clear

runner-live: ## Make a published patched runner live, a newer or an earlier one, e.g. VERSION=2.339.1-0123456789ab. Going back refuses the one it leaves
	$(RUNNER) live $(VERSION)

runner-versions: ## List the published patched runners, and which is live, the candidate or refused
	@$(RUNNER) list

runner-record: ## List each time a patched runner went live, and whether it needed help
	@$(RUNNER) record

runner-clean: ## Remove the patched runners older than 90 days, but never the live one, the one before it or the candidate
	$(RUNNER) clean
