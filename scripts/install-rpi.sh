#!/usr/bin/env bash
# ==============================================================================
# Raspberry Pi Task Manager — Universal Automated Host Installer
# Configures Linux PAM authentication, shadow permissions, Bluetooth & OBEX
# file transfers, systemd service, and runtime dependencies on Raspberry Pi OS,
# Debian, or Ubuntu SBCs.
# ==============================================================================

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${BLUE}======================================================${NC}"
echo -e "${BLUE}  Raspberry Pi Task Manager — Host Installation      ${NC}"
echo -e "${BLUE}======================================================${NC}"

# 1. Platform Check
if [[ "$(uname -s)" != "Linux" ]]; then
  echo -e "${RED}[ERROR] This installer is designed for Linux SBCs (Raspberry Pi OS / Debian / Ubuntu).${NC}"
  exit 1
fi

CURRENT_USER="${SUDO_USER:-$(whoami)}"
USER_UID="$(id -u "${CURRENT_USER}")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo -e "${GREEN}[1/7] Running for user: ${CURRENT_USER} (UID ${USER_UID})${NC}"
echo -e "${GREEN}      Backend directory: ${BACKEND_DIR}${NC}"

# 2. Package Dependencies
echo -e "${BLUE}[2/7] Verifying system packages (python3, libpam0g, procps, coreutils, curl, avahi-daemon, build-essential)...${NC}"
sudo apt-get update -y
sudo apt-get install -y python3 libpam0g procps coreutils curl avahi-daemon build-essential

# 3. Node.js Version Check
echo -e "${BLUE}[3/7] Checking Node.js installation...${NC}"
if ! command -v node > /dev/null 2>&1; then
  echo -e "${YELLOW}Node.js not found. Installing Node.js 20 LTS via NodeSource...${NC}"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

NODE_VERSION=$(node -v)
echo -e "${GREEN}      Node.js version: ${NODE_VERSION}${NC}"

# 4. Shadow Group Configuration for PAM Password Checking
# Non-root accounts require membership in group 'shadow' (GID 42) to invoke
# /sbin/unix_chkpwd and verify other system users without running as root.
echo -e "${BLUE}[4/7] Configuring PAM permissions and shadow group membership...${NC}"
if ! groups "${CURRENT_USER}" | grep -q '\bshadow\b'; then
  sudo usermod -aG shadow "${CURRENT_USER}"
  echo -e "${GREEN}      Added ${CURRENT_USER} to group 'shadow'${NC}"
else
  echo -e "${GREEN}      ${CURRENT_USER} is already a member of 'shadow'${NC}"
fi

# Install PAM service configuration file
sudo tee /etc/pam.d/task-manager > /dev/null << 'EOF'
#%PAM-1.0
auth    required   pam_unix.so nullok
account required   pam_unix.so
EOF
sudo chmod 644 /etc/pam.d/task-manager
echo -e "${GREEN}      Created /etc/pam.d/task-manager${NC}"

if [[ -f "${BACKEND_DIR}/engines/database-security-engine/adapters/pam-helper/pam_authenticator.py" ]]; then
  chmod +x "${BACKEND_DIR}/engines/database-security-engine/adapters/pam-helper/pam_authenticator.py" || true
fi

# 5. Bluetooth & OBEX File Transfer Setup
echo -e "${BLUE}[5/8] Configuring Bluetooth & OBEX services...${NC}"
chmod +x "${SCRIPT_DIR}/setup-bluetooth.sh" || true
bash "${SCRIPT_DIR}/setup-bluetooth.sh" "${CURRENT_USER}"

# 6. Native sched_ext & Privileged Local Supervisor Setup
echo -e "${BLUE}[6/8] Configuring sched_ext supervisor daemon and unprivileged runner...${NC}"
chmod +x "${SCRIPT_DIR}/setup-sched-ext.sh" || true
bash "${SCRIPT_DIR}/setup-sched-ext.sh" "${CURRENT_USER}"

# Optional Avahi mDNS discovery registration
if [[ -d /etc/avahi/services ]] && [[ -f "${BACKEND_DIR}/config/avahi/taskmanager.service" ]]; then
  sudo cp "${BACKEND_DIR}/config/avahi/taskmanager.service" /etc/avahi/services/taskmanager.service
  sudo systemctl restart avahi-daemon || true
  echo -e "${GREEN}      Registered Avahi mDNS service (/etc/avahi/services/taskmanager.service)${NC}"
fi

# 7. Backend NPM Dependencies
echo -e "${BLUE}[7/8] Installing backend dependencies...${NC}"
npm --prefix "${BACKEND_DIR}" install --omit=dev

# 8. Systemd Service Installation
echo -e "${BLUE}[8/8] Installing systemd background service (my-node-app.service)...${NC}"
NODE_BIN="$(command -v node)"

sudo tee /etc/systemd/system/my-node-app.service > /dev/null << EOF
[Unit]
Description=Raspberry Pi Task Manager Application
Documentation=https://github.com/mr-boring-sunil/task-manager-backend
After=network.target bluetooth.service taskmgr-scxd.service
Wants=bluetooth.service taskmgr-scxd.service

[Service]
Type=simple
User=${CURRENT_USER}
Group=${CURRENT_USER}
SupplementaryGroups=shadow

# Kernel capabilities to manage process niceness and privileges:
AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_SYS_NICE
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_SYS_NICE

WorkingDirectory=${BACKEND_DIR}
ExecStart=${NODE_BIN} ${BACKEND_DIR}/server.js

Restart=always
RestartSec=5

Environment=NODE_ENV=production
Environment=PORT=5000
Environment=XDG_RUNTIME_DIR=/run/user/${USER_UID}
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${USER_UID}/bus

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable my-node-app.service
sudo systemctl restart my-node-app.service

echo -e "\n${GREEN}======================================================${NC}"
echo -e "${GREEN}  Installation Complete! Service is active.           ${NC}"
echo -e "${GREEN}======================================================${NC}"
sudo systemctl status my-node-app.service --no-pager || true

echo -e "\n${BLUE}Health Check:${NC}"
curl -s http://localhost:5000/health || echo -e "\n${YELLOW}Service is starting up...${NC}"
echo ""
