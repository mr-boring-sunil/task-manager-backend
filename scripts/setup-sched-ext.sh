#!/usr/bin/env bash
# ==============================================================================
# Raspberry Pi Task Manager — Native sched_ext & Privileged Supervisor Setup
# Builds taskmgr-scxd, compiles BPF objects when kernel BTF/sched_ext exist,
# provisions unprivileged taskmgr-runner user + runs base directory, and
# installs taskmgr-scxd.service.
# ==============================================================================

set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "[ERROR] setup-sched-ext.sh must be run on Linux."
  exit 1
fi

BACKEND_USER="${1:-${SUDO_USER:-$(whoami)}}"
RUNNER_USER="${RUNNER_USER:-taskmgr-runner}"
RUNS_BASE_DIR="${RUNS_BASE_DIR:-/var/lib/task-manager/runs}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NATIVE_DIR="${BACKEND_DIR}/native/scx_taskmgr"

echo "[SCX 1/4] Installing native build dependencies (clang, llvm, libbpf-dev, libelf-dev, zlib1g-dev)..."
sudo apt-get update -y
sudo apt-get install -y clang llvm libbpf-dev libelf-dev zlib1g-dev pkg-config || true
sudo apt-get install -y bpftool linux-tools-common || true

echo "[SCX 2/4] Provisioning unprivileged runner identity '${RUNNER_USER}' and runs directory '${RUNS_BASE_DIR}'..."
if ! id "${RUNNER_USER}" > /dev/null 2>&1; then
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin "${RUNNER_USER}"
fi

sudo mkdir -p "${RUNS_BASE_DIR}"
sudo chown "${BACKEND_USER}:${RUNNER_USER}" "${RUNS_BASE_DIR}"
sudo chmod 0750 "${RUNS_BASE_DIR}"

echo "[SCX 3/4] Building taskmgr-scxd and BPF objects in ${NATIVE_DIR}..."
make -C "${NATIVE_DIR}" clean || true
make -C "${NATIVE_DIR}" daemon
make -C "${NATIVE_DIR}" bpf || true

echo "[SCX 4/4] Installing systemd unit taskmgr-scxd.service..."
BACKEND_GROUP="$(id -gn "${BACKEND_USER}")"

sudo tee /etc/systemd/system/taskmgr-scxd.service > /dev/null << EOF
[Unit]
Description=Raspberry Pi Task Manager Privileged Supervisor & sched_ext Daemon
After=local-fs.target
Before=my-node-app.service

[Service]
Type=simple
User=root
Group=root
ExecStart=${NATIVE_DIR}/taskmgr-scxd --socket /run/task-manager/scxd.sock --runner-user ${RUNNER_USER} --backend-group ${BACKEND_GROUP} --bpf-dir ${NATIVE_DIR}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable taskmgr-scxd.service
sudo systemctl restart taskmgr-scxd.service
echo "[SCX OK] taskmgr-scxd.service is installed."
