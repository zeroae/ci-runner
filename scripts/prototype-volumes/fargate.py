# /// script
# dependencies = ["boto3==1.45.11"]
# ///
"""PROTOTYPE. Without --live, validate AWS request shapes entirely offline."""

import argparse
import json
import os
import time
import uuid
from pathlib import Path
import boto3
from botocore.exceptions import ClientError
from botocore.validate import validate_parameters

args = argparse.ArgumentParser(description=__doc__)
args.add_argument("--live", action="store_true")
args.add_argument("--arch", choices=["x64", "arm64", "both"], default="both")
options = args.parse_args()
name = "volume-proof-" + uuid.uuid4().hex[:12]
tags = [{"Key": "volume-proof", "Value": name}]
policy = "arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRolePolicyForVolumes"
role_name = "PowerUserPB-" + name
source = Path(__file__).with_name("build.sh").read_text()
mount = "/home/runner/_work/zstd"


def now():
    return time.time_ns() // 1000000


def definition(arch, disk, image, executor, group):
    return dict(
        family=name + "-" + arch,
        requiresCompatibilities=["FARGATE"],
        networkMode="awsvpc",
        cpu="2048",
        memory="8192",
        ephemeralStorage={"sizeInGiB": 50},
        executionRoleArn=executor,
        runtimePlatform=dict(
            operatingSystemFamily="LINUX", cpuArchitecture="ARM64" if arch == "arm64" else "X86_64"
        ),
        volumes=[dict(name="saved", configuredAtLaunch=True)] if disk else [],
        containerDefinitions=[
            dict(
                name="runner",
                image=image,
                essential=True,
                entryPoint=["bash", "-ec"],
                command=[source],
                user="1001",
                mountPoints=[dict(sourceVolume="saved", containerPath=mount)] if disk else [],
                logConfiguration=dict(
                    logDriver="awslogs",
                    options={
                        "awslogs-group": group,
                        "awslogs-region": "us-east-1",
                        "awslogs-stream-prefix": name,
                    },
                ),
            )
        ],
    )


def request(trial, definition_arn, role, network, cluster, seed):
    config = dict(
        roleArn=role,
        volumeType="gp3",
        sizeInGiB=50,
        encrypted=True,
        filesystemType="ext4",
        terminationPolicy={"deleteOnTermination": True},
        tagSpecifications=[dict(resourceType="volume", tags=[dict(key="volume-proof", value=name)])],
    )
    if seed:
        config["snapshotId"] = seed
    volumes = [] if trial == "baseline" else [dict(name="saved", managedEBSVolume=config)]
    return dict(
        cluster=cluster,
        taskDefinition=definition_arn,
        networkConfiguration=network,
        startedBy=name,
        # Include the probe in the launcher's ordinary capacity accounting.
        tags=[dict(key="ci-runner:capacity", value="ci-fargate"), dict(key="ci-runner:vcpus", value="2")],
        capacityProviderStrategy=[dict(capacityProvider="FARGATE", weight=1)],
        platformVersion="1.4.0",
        volumeConfigurations=volumes,
        clientToken=str(uuid.uuid4()),
        overrides=dict(
            containerOverrides=[
                dict(
                    name="runner",
                    environment=[
                        dict(name="TRIAL", value=trial),
                        dict(name="HOLD_SECONDS", value="90" if volumes else "0"),
                    ],
                )
            ]
        ),
    )


if not options.live:
    from botocore.session import Session

    ecs_model = Session().get_service_model("ecs")
    for arch in ["arm64", "x64"]:
        for trial in ["baseline", "cold", "warm", "edit"]:
            td = definition(arch, trial != "baseline", "image", "executor", "group")
            run = request(
                trial,
                "definition",
                "role",
                dict(awsvpcConfiguration=dict(subnets=["subnet"])),
                "cluster",
                "snap-00000000000000000" if trial in ("warm", "edit") else None,
            )
            for op, payload in [("RegisterTaskDefinition", td), ("RunTask", run)]:
                validate_parameters(payload, ecs_model.operation_model(op).input_shape)
    print("Eight ECS task definition and launch pairs passed local SDK input validation. No AWS calls.")
    raise SystemExit

session = boto3.Session(
    profile_name=os.getenv("AWS_PROFILE", "zeroae-code/ZAEPowerUserAccess"), region_name="us-east-1"
)
ecs, ec2, logs, iam = (session.client(s) for s in ("ecs", "ec2", "logs", "iam"))
stack = session.client("cloudformation").describe_stacks(StackName="ci-runner")["Stacks"][0]
out = {item["OutputKey"]: item["OutputValue"] for item in stack["Outputs"]}
cluster = out["ClusterName"]
base = ecs.describe_task_definition(taskDefinition=out["TaskDefinitionArn"])["taskDefinition"]
container = base["containerDefinitions"][0]
group = container["logConfiguration"]["options"]["awslogs-group"]
subnets = ec2.describe_subnets(SubnetIds=out["SubnetIds"].split(","))["Subnets"]
network = dict(
    awsvpcConfiguration=dict(
        assignPublicIp="ENABLED",
        securityGroups=[out["SecurityGroupId"]],
        subnets=[s["SubnetId"] for s in subnets if s["AvailabilityZoneId"] != "use1-az3"],
    )
)
assert network["awsvpcConfiguration"]["subnets"]
print("Scratch resource tag volume-proof=" + name, flush=True)


def until(fn, seconds=300):
    expires = time.monotonic() + seconds
    while time.monotonic() < expires:
        result = fn()
        if result:
            return result
        time.sleep(2)
    raise TimeoutError(fn.__name__)


def volumes():
    return ec2.describe_volumes(Filters=[dict(Name="tag:volume-proof", Values=[name])])["Volumes"]


def room():
    # Keep two vCPUs free for other jobs. Each invocation runs one task at a time.
    tasks = ecs.list_tasks(cluster=cluster, maxResults=100)
    if tasks.get("nextToken"):
        raise RuntimeError("Check the busy cluster before running another probe")
    used = 0
    if tasks["taskArns"]:
        active = ecs.describe_tasks(cluster=cluster, tasks=tasks["taskArns"])["tasks"]
        used = sum(int(t["cpu"]) for t in active if t.get("capacityProviderName") != "FARGATE_SPOT")
    return used + 4096 <= 1024 * int(
        next(p["ParameterValue"] for p in stack["Parameters"] if p["ParameterKey"] == "FargateVcpuCap")
    )


def changed_bytes(seed, snap):
    # Only request block indices. The build's output size and the snapshot's
    # full size don't tell us what changed relative to the cold build.
    client = session.client("ebs")
    params = dict(FirstSnapshotId=seed, SecondSnapshotId=snap, MaxResults=10000)
    changed = 0
    while True:
        page = client.list_changed_blocks(**params)
        changed += len(page["ChangedBlocks"]) * page["BlockSize"]
        if not page.get("NextToken"):
            return changed
        params["NextToken"] = page["NextToken"]


def trial(kind, arn, seed):
    until(room)
    print("Launching", kind, time.strftime("%H:%M:%S UTC", time.gmtime()), flush=True)
    request_start = now()
    r = ecs.run_task(**request(kind, arn, role, network, cluster, seed))
    if not r["tasks"]:
        raise RuntimeError(r["failures"])
    task = r["tasks"][0]["taskArn"]
    launched.append(task)
    stream = name + "/runner/" + task.split("/")[-1]

    def status():
        return ecs.describe_tasks(cluster=cluster, tasks=[task])["tasks"][0]

    def report():
        try:
            events = logs.get_log_events(logGroupName=group, logStreamName=stream, startFromHead=True)[
                "events"
            ]
        except logs.exceptions.ResourceNotFoundException:
            events = []
        for event in events:
            if event["message"].startswith("VOLUME_PROOF "):
                return json.loads(event["message"].split(" ", 1)[1])
        state = status()
        if state["lastStatus"] == "STOPPED" and state["containers"][0].get("exitCode") != 0:
            raise RuntimeError(state.get("stoppedReason"), state["containers"][0].get("reason"))

    snap = None
    try:
        result = until(report)
        state = status()
        # Compare from ECS task creation so the operator's network latency
        # does not bias the task launch or checkout comparison.
        start = round(1000 * state["createdAt"].timestamp())
        result["run_request_ms"] = start - request_start
        result["launch_ms"] = result["start"] - start
        result["image"] = state["containers"][0].get("imageDigest")
        result["zone"] = state.get("availabilityZone")
        result["until_flush_ms"] = result["flush_done"] - start
        if kind != "baseline":
            disks = [disk for disk in volumes() if disk["State"] == "in-use"]
            if len(disks) != 1:
                raise RuntimeError("expected one attached scratch disk")
            request_at = now()
            snap = ec2.create_snapshot(
                VolumeId=disks[0]["VolumeId"],
                Description=name,
                TagSpecifications=[dict(ResourceType="snapshot", Tags=tags)],
            )["SnapshotId"]
            snapshots.append(snap)
            ack = now()
            result.update(ack_ms=ack - request_at, log_delay_ms=request_at - result["flush_done"], gib=50)
            print("Snapshot acknowledged", kind, result["ack_ms"], "ms", flush=True)
    finally:
        if status()["lastStatus"] not in ("STOPPED", "DEPROVISIONING", "STOPPING"):
            ecs.stop_task(cluster=cluster, task=task, reason="Disposable build measurement complete")
    if snap:

        def complete():
            s = ec2.describe_snapshots(SnapshotIds=[snap])["Snapshots"][0]
            if s["State"] == "error":
                raise RuntimeError("snapshot failed")
            return s if s["State"] == "completed" else None

        completed = until(complete)
        result["ready_after_ack_ms"] = now() - ack
        if completed.get("CompletionTime"):
            result["ebs_ms"] = round(
                1000 * (completed["CompletionTime"] - completed["StartTime"]).total_seconds()
            )
        result["snapshot_bytes"] = completed.get("FullSnapshotSizeInBytes")
    if seed:
        try:
            result["changed_bytes"] = changed_bytes(seed, snap)
        except ClientError as exc:
            print("Block comparison unavailable", exc.response["Error"]["Code"], flush=True)
    print(json.dumps(result), flush=True)
    until(lambda: status()["lastStatus"] == "STOPPED")
    return snap, result["digest"]


def released():
    # A task with desiredStatus STOPPED can still be deprovisioning its disk.
    if ecs.list_tasks(cluster=cluster, startedBy=name)["taskArns"]:
        return False
    if launched:
        response = ecs.describe_tasks(cluster=cluster, tasks=launched)
        if response.get("failures") or any(t["lastStatus"] != "STOPPED" for t in response["tasks"]):
            return False
    # After EC2 accepts deletion, a detached disk can remain visible for minutes.
    return all(not d["Attachments"] and d["State"] in ("deleting", "deleted") for d in volumes())


role = os.getenv("EBS_ROLE_ARN")
created = attached = False
snapshots, definitions, launched = [], [], []
try:
    if not role:
        # ECS assumes this role. No task role is passed to the container.
        trust = dict(
            Version="2012-10-17",
            Statement=[
                dict(
                    Effect="Allow",
                    Principal=dict(Service="ecs.amazonaws.com"),
                    Action="sts:AssumeRole",
                    Condition={"StringEquals": {"aws:SourceAccount": stack["StackId"].split(":")[4]}},
                )
            ],
        )
        role = iam.create_role(
            RoleName=role_name,
            AssumeRolePolicyDocument=json.dumps(trust),
            PermissionsBoundary="arn:aws:iam::aws:policy/PowerUserAccess",
            Tags=tags,
        )["Role"]["Arn"]
        created = True
        iam.attach_role_policy(RoleName=role_name, PolicyArn=policy)
        attached = True
        time.sleep(12)
    for arch in ["arm64", "x64"] if options.arch == "both" else [options.arch]:
        for disk in [False, True]:
            td = definition(arch, disk, container["image"], base["executionRoleArn"], group)
            arn = ecs.register_task_definition(**td)["taskDefinition"]["taskDefinitionArn"]
            definitions.append(arn)
            if not disk:
                _, digest = trial("baseline", arn, None)
            else:
                seed, d = trial("cold", arn, None)
                assert d == digest
                for kind in ("warm", "edit"):
                    _, d = trial(kind, arn, seed)
                    assert d == digest
finally:
    for arn in definitions:
        ecs.deregister_task_definition(taskDefinition=arn)
    if definitions:
        ecs.delete_task_definitions(taskDefinitions=definitions)
    for snap in snapshots:
        ec2.delete_snapshot(SnapshotId=snap)
    if created or definitions:
        until(released, 900)
    if created:
        if attached:
            iam.detach_role_policy(RoleName=role_name, PolicyArn=policy)
        iam.delete_role(RoleName=role_name)
    print(name, "disks still visible after deletion requests:", len(volumes()))
