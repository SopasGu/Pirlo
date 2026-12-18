#!/usr/bin/env bash
# Disposable control runner + a nested, network-restricted OpenClaw guest.
set -euo pipefail
# A fresh GitHub-hosted runner, or a disposable lab VM whose marker holds its own machine ID.
lab_machine() {
    [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] ||
        [[ -s /etc/pirlo-lab-vm && "$(cat /etc/pirlo-lab-vm)" == "$(cat /etc/machine-id)" ]]
}
lab_machine
sudo test -c /dev/kvm || { echo "No KVM on this runner. VM test cannot run."; exit 1; }
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils cloud-image-utils acl
sudo setfacl -m "u:$(id -un):rw" /dev/kvm
umask 077
vm=$(mktemp -d)
cleanup() {
    if [[ $1 != 0 && -f "$vm/serial" ]]; then
        grep -Ei 'failed|error|panic|cloud-init.*finished' "$vm/serial" | tail -10 || true
    fi
    # The control-side forward outlives this script unless stopped, and would hold its ports.
    pkill -f -- "ssh -F $vm/ssh.conf -fN" || true
    if [[ -n ${guest:-} ]]; then kill "$guest" || true; wait "$guest" || true; fi
    rm -rf "$vm"
}
trap 'cleanup $?' EXIT
export PIRLO_VM="$vm"
pushd "$vm"
base=https://cloud-images.ubuntu.com/noble/current
image=noble-server-cloudimg-amd64.img
for file in SHA256SUMS SHA256SUMS.gpg "$image"; do
    curl -fsSL --retry 3 "$base/$file" -o "$file"
done
key=D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81
mkdir keys
curl -fsSL --retry 3 "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x$key" |
    gpg --homedir keys --batch --import
gpg --homedir keys --batch --export "$key" > signing.gpg
gpgv --keyring "$vm/signing.gpg" SHA256SUMS.gpg SHA256SUMS
awk -v file="$image" '$2 == file || $2 == "*" file { print $1 "  " file }' SHA256SUMS > image.sha256
sha256sum --check image.sha256
cat image.sha256
qemu-img resize -f qcow2 "$image" 9G
ssh-keygen -q -t ed25519 -N '' -f owner
cat >user-data <<EOF
#cloud-config
users:
  - name: claw
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat owner.pub)
ssh_pwauth: false
disable_root: true
EOF
cloud-localds seed.img user-data
# One inbound SSH port, no guest-initiated network routes or shared filesystem.
qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 3300 -display none -monitor none \
    -serial file:"$vm/serial" -no-reboot \
    -drive "file=$image,if=virtio,format=qcow2" -drive file=seed.img,if=virtio,format=raw \
    -nic user,model=virtio-net-pci,restrict=on,hostfwd=tcp:127.0.0.1:22220-:22 &
guest=$!
cat > ssh.conf <<EOF
Host agent
  HostName 127.0.0.1
  Port 22220
  User claw
  IdentityFile $vm/owner
  IdentitiesOnly yes
  UserKnownHostsFile $vm/known_hosts
  StrictHostKeyChecking accept-new
  BatchMode yes
  ConnectTimeout 4
  ExitOnForwardFailure yes
  ForwardAgent no
EOF
for i in {1..75}; do
    kill -0 "$guest"
    if ssh -F ssh.conf agent true 2>/dev/null; then break; fi
    sleep 2
done
ssh -F ssh.conf agent 'uname -rm; id; test "$(id -u)" != 0'
host=$(cat /proc/sys/kernel/random/boot_id)
peer=$(ssh -F ssh.conf agent cat /proc/sys/kernel/random/boot_id)
[[ -n "$peer" && "$host" != "$peer" ]]
echo "PASS: distinct control and guest kernels, unprivileged guest account"
popd
# Transfer the agent runtime only. The guest gets no host mounts or management keys.
ssh_guest=(ssh -F "$vm/ssh.conf" agent)
tar -C /tmp -cf - openclaw-runtime | "${ssh_guest[@]}" 'tar -C /tmp -xf -'
tar -C openclaw -cf - . | "${ssh_guest[@]}" 'mkdir pirlo && tar -C pirlo -xf -'
"${ssh_guest[@]}" 'cat >node && chmod 700 node && ./node --version' <"$(command -v node)"
# Control initiates the only tunnel. Reverse forwards carry client and model traffic.
ssh -F "$vm/ssh.conf" -fN -L 127.0.0.1:18789:127.0.0.1:18789 \
    -R 127.0.0.1:18767:127.0.0.1:18767 -R 127.0.0.1:18890:127.0.0.1:18890 agent
"$@"
