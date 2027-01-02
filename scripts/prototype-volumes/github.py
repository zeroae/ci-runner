#!/usr/bin/env python3
"""PROTOTYPE. Exercise GitHub's real job hooks in throwaway Docker runners."""

import json
import os
import platform
import subprocess
import sys
import time
import uuid
from pathlib import Path

here = Path(__file__).resolve().parent
repo = os.environ["REPO"]
image = os.getenv("IMAGE", "ghcr.io/zeroae/ci-runner:latest")
archive = Path(sys.argv[1]).resolve() / (
    "task-arm64.tar.gz" if platform.machine() == "aarch64" else "task.tar.gz"
)
label = "volume-probe-" + uuid.uuid4().hex[:12]
variant = sys.argv[2] if len(sys.argv) > 2 else "full"
assert variant in (
    "full",
    "implicit",
    "move",
    "symlink",
    "sibling",
    "read",
    "missing",
    "invalid",
    "overlap",
    "failure",
    "cancel",
)
mount = "/volume" if variant in ("sibling", "symlink") else "/home/runner/_work/" + repo.split("/")[1]
assert archive.is_file()
snapshot = None


def call(*cmd, data=None, optional=False, timeout=40):
    p = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout)
    if p.returncode and not optional:
        raise RuntimeError(f"{cmd[0]} {cmd[1]} failed: " + p.stderr.decode().replace(repo, "<repo>")[:200])
    return p.stdout if not p.returncode else b""


def api(path, body=None, method="GET", optional=False):
    args = ["gh", "api", "-X", method if body is None else "POST", "repos/" + repo + "/" + path]
    if body is not None:
        args.extend(["--input", "-"])
    result = call(*args, data=None if body is None else json.dumps(body).encode(), optional=optional)
    return json.loads(result or b"null")


def wait_for(fn, seconds=90):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(1)
    raise TimeoutError(fn.__name__)


def job_for(runner_id):
    jobs = api(f"actions/runs/{run}/jobs")["jobs"]
    return next((job for job in jobs if job["runner_id"] == runner_id), None)


def launch(index):
    global snapshot
    name = label + "-" + str(index)
    jit = api(
        "actions/runners/generate-jitconfig",
        dict(name=name, runner_group_id=1, labels=["self-hosted", label], work_folder="_work"),
    )
    runner_id = jit["runner"]["id"]

    def inside(*cmd, **opts):
        return call("docker", "exec", "-i", name, *cmd, **opts)

    def report(field):
        return json.loads(inside("cat", "/tmp/" + field + ".json", optional=True) or b"null")

    try:
        extra = []
        if variant == "move":
            # An ordinary sidecar sharing a job volume with the runner.
            call(
                "docker",
                "run",
                "-d",
                "--name",
                name + "-service",
                "-v",
                name + ":/data",
                image,
                "bash",
                "-ec",
                "sudo touch /data/sidecar && sleep 360",
            )
            extra = ["-v", name + ":/mnt/services/registry"]
        call(
            "docker",
            "run",
            "-d",
            "--name",
            name,
            "--cpus=2",
            "--memory=4g",
            "-v",
            f"{archive}:/task.tgz:ro",
            "-v",
            f"{here}:/probe:ro",
            "-v",
            mount,
            "-e",
            "PROOF_MOUNT=" + mount,
            *extra,
            image,
            "sleep",
            "360",
        )
        inside("sudo", "chown", "runner", "/home/runner/_work" if mount != "/volume" else mount, mount)
        if snapshot:
            inside("tar", "-C", mount, "-xf", "-", data=snapshot)
        proc = subprocess.Popen(
            ["docker", "exec", "-i", name, "bash", "/probe/worker.sh"], stdin=subprocess.PIPE
        )
        proc.stdin.write((jit["encoded_jit_config"] + "\n").encode())
        proc.stdin.close()
        job = wait_for(lambda: job_for(runner_id) if proc.poll() is None else {"error": 1})
        if "error" in job:
            raise RuntimeError("runner exited before assignment")

        def ended():
            if variant == "cancel" and report("after") and not ended.cancelled:
                api(f"actions/runs/{run}/cancel", {})
                ended.cancelled = True
            return report("save") or proc.poll() is not None

        ended.cancelled = False
        wait_for(ended, 150)
        receipt = report("save") or {}
        candidate = None
        if "ids" in receipt:
            jobs = api(f"actions/runs/{run}/jobs")["jobs"]
            job = next(j for j in jobs if j["runner_id"] == runner_id)
            expected = [
                str(meta["id"]),
                str(run),
                str(job["run_attempt"]),
                job["check_run_url"].split("/")[-1],
            ]
            matches = [a == b for a, b in zip(receipt.pop("ids"), expected)]
            receipt.update(
                matches=matches,
                state=job["status"],
                siblings=[j["status"] for j in jobs if j["id"] != job["id"]],
            )
            if matches == [True] * 4 and receipt["same"] and job["status"] == "in_progress":
                candidate = inside("tar", "-C", mount, "-cf", "-", ".")
            inside("touch", "/tmp/ack")
            receipt["ack_ms"] = time.time_ns() // 1000000 - receipt["at"]
        code = proc.wait(timeout=65)
        job = wait_for(lambda: j if (j := job_for(runner_id)) and j["conclusion"] else None, 30)
        fields = {k: report(k) for k in ["setup", "before", "after"]}
        if variant == "move":
            call(
                "docker",
                "exec",
                name + "-service",
                "bash",
                "-ec",
                "test -e /data/sidecar && test ! -e /data/.proof",
            )
        print(
            json.dumps(
                dict(
                    index=index,
                    worker=code,
                    **fields,
                    save=receipt,
                    result=job["conclusion"],
                    steps=[s["conclusion"] for s in job["steps"]],
                )
            )
        )
        if job["conclusion"] == "success" and candidate:
            snapshot = candidate
        expected = {
            "symlink": "failure",
            "invalid": "failure",
            "overlap": "failure",
            "missing": "failure",
            "failure": "failure",
            "cancel": "cancelled",
        }.get(variant, "success")
        if job["conclusion"] != expected or (
            expected == "success" and (not fields["after"] or (variant != "read" and not candidate))
        ):
            raise RuntimeError("unexpected outcome")
    finally:
        call("docker", "rm", "-fv", name, optional=True)
        if variant == "move":
            call("docker", "rm", "-fv", name + "-service", optional=True)
            call("docker", "volume", "rm", name, optional=True)
        api(f"actions/runners/{runner_id}", method="DELETE", optional=True)


meta = json.loads(call("gh", "api", "repos/" + repo))
if not meta["private"] or not meta["permissions"]["admin"] or meta["archived"]:
    raise RuntimeError("Use a private scratch repository you administer")
workflow = (here / "job.yml").read_text().replace("PROBE_LABEL", label)
if variant == "implicit":
    workflow = workflow[: workflow.index("        env:")] + workflow[workflow.index("    steps:") :]
if variant == "move":
    workflow = workflow.replace(
        "          - registry:/home/runner/.cargo/registry",
        """          - registry:${{ github.run_attempt == '1' && '/home/runner/.cargo/registry' || '/home/runner/.cache/build' }}
          - ${{ github.run_attempt == '1' && 'old' || 'fresh' }}:/home/runner/.cache/extra
      sidecar:
        image: ghcr.io/zeroae/ci-runner:latest
        volumes: [registry:/data]""",
    )
if variant == "sibling":
    workflow = (
        workflow.replace("workspace:${{ github.workspace }}", "build:${{ github.workspace }}/target")
        .replace("path: .", "path: src")
        .replace("clean: false", "clean: true")
    )
if variant in ("invalid", "overlap"):
    workflow = workflow.replace(
        "/home/runner/.cargo/registry", "/etc" if variant == "invalid" else "${{ github.workspace }}/target"
    )
if variant in ("read", "missing"):
    workflow = workflow.replace("      id-token: write\n", "")
if variant == "read":
    workflow = workflow.replace("SAVE: 'true'", "SAVE: 'false'")
if variant in ("failure", "cancel"):
    workflow += "      - run: " + ("exit 1" if variant == "failure" else "sleep 90") + "\n"
if variant not in ("full", "sibling", "implicit"):
    workflow = workflow.replace("[one, two]", "[one]")
tree = api(
    "git/trees",
    {"tree": [dict(path=".github/workflows/probe.yml", mode="100644", type="blob", content=workflow)]},
)
commit = api("git/commits", dict(tree=tree["sha"], message="Disposable volume hook proof", parents=[]))["sha"]
api("git/refs", dict(ref="refs/heads/" + label, sha=commit))
run = None
try:
    print("private canary", label, variant)
    run = wait_for(
        lambda: next(
            (
                r["id"]
                for r in api("actions/runs?branch=" + label)["workflow_runs"]
                if r["head_sha"] == commit
            ),
            None,
        )
    )

    def ready():
        info = api(f"actions/runs/{run}")
        if info["status"] == "completed":
            raise RuntimeError("workflow never queued: " + str(info["conclusion"]))
        return api(f"actions/runs/{run}/jobs")["jobs"]

    wait_for(ready)
    launch(1)
    if variant in ("full", "sibling", "implicit"):
        launch(2)
    wait_for(lambda: api(f"actions/runs/{run}")["status"] == "completed")
    if variant in ("full", "move"):
        api(f"actions/runs/{run}/rerun", {})
        wait_for(lambda: api(f"actions/runs/{run}")["run_attempt"] == 2)
        if variant == "move":
            launch(2)
        else:
            launch(3)
            launch(4)
        wait_for(lambda: api(f"actions/runs/{run}")["status"] == "completed")
finally:
    if run and api(f"actions/runs/{run}")["status"] != "completed":
        api(f"actions/runs/{run}/cancel", {}, optional=True)
    current = api("git/ref/heads/" + label, optional=True)
    if current and current["object"]["sha"] == commit:
        api("git/refs/heads/" + label, method="DELETE")
        print("scratch branch removed")
