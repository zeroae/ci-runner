#!/usr/bin/env bash
set -euo pipefail
# The job image and listener have the same runner tools and Node runtimes.
sudo ln -s /home/runner/externals /__e
sudo mkdir -p /github
sudo ln -s /__w/_temp/_github_home /github/home
sudo ln -s /__w/_temp/_github_workflow /github/workflow
chmod go-w "$HOME"
printf "%s" "$ECS_CONTAINER_METADATA_URI_V4" | sudo tee /run/ci-probe-metadata >/dev/null
# Ship OpenSSH from the distribution, and expose only the job-specific client key.
sudo apt-get -qq update
sudo DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends openssh-server >/dev/null
mkdir -m 700 -p "$HOME/.ssh"
echo "restrict,command=\"/usr/bin/python3 -I /opt/ci-probe/remote-step.py\" $CLIENT_KEY" >"$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"
sudo mkdir -p /run/sshd
sudo ssh-keygen -q -t ed25519 -N '' -f /run/sshd/job-host-key
for port in $SERVICE_PORTS; do
  timeout 60 bash -c 'until (: >/dev/tcp/127.0.0.1/"$1") 2>/dev/null; do sleep .2; done' -- "$port"
done
cp /run/sshd/job-host-key.pub "/__w/$JOB_NONCE.host.pub"
exec sudo /usr/sbin/sshd -D -e -f /dev/null -p 2222 -h /run/sshd/job-host-key \
  -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitRootLogin=no \
  -o UsePAM=yes -o AllowUsers=runner -o AllowTcpForwarding=no -o PermitTunnel=no
