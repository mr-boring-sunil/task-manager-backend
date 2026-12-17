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
USER_HOME="$(getent passwd "${CURRENT_USER}" | cut -d: -f6)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo -e "${GREEN}[1/8] Running for user: ${CURRENT_USER} (UID ${USER_UID})${NC}"
echo -e "${GREEN}      Backend directory: ${BACKEND_DIR}${NC}"

# 2. Package Dependencies
echo -e "${BLUE}[2/8] Verifying system packages (python3, libpam0g, procps, coreutils, curl, openssl, avahi-daemon, build-essential)...${NC}"
sudo apt-get update -y
sudo apt-get install -y python3 util-linux libpam0g procps coreutils curl openssl avahi-daemon build-essential

# 3. Node.js Version Check
echo -e "${BLUE}[3/8] Checking Node.js installation...${NC}"
if ! command -v node > /dev/null 2>&1; then
  echo -e "${YELLOW}Node.js not found. Installing Node.js 20 LTS...${NC}"
  if curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs; then
    true
  else
    echo -e "${YELLOW}NodeSource unavailable for $(dpkg --print-architecture); falling back to Debian/Raspbian APT nodejs/npm...${NC}"
    sudo apt-get install -y nodejs npm
  fi
fi
if ! command -v npm > /dev/null 2>&1; then
  sudo apt-get install -y npm
fi

NODE_VERSION=$(node -v)
echo -e "${GREEN}      Node.js version: ${NODE_VERSION}${NC}"

# 4. Shadow/Storage Groups, PAM & Sudoers Configuration
# Non-root accounts require membership in group 'shadow' (GID 42) to invoke
# /sbin/unix_chkpwd and verify other system users without running as root.
echo -e "${BLUE}[4/8] Configuring PAM permissions, groups, and sudoers privileges...${NC}"
if ! groups "${CURRENT_USER}" | grep -q '\bshadow\b'; then
  sudo usermod -aG shadow "${CURRENT_USER}"
  echo -e "${GREEN}      Added ${CURRENT_USER} to group 'shadow'${NC}"
else
  echo -e "${GREEN}      ${CURRENT_USER} is already a member of 'shadow'${NC}"
fi

if getent group plugdev > /dev/null 2>&1 && ! groups "${CURRENT_USER}" | grep -q '\bplugdev\b'; then
  sudo usermod -aG plugdev "${CURRENT_USER}"
  echo -e "${GREEN}      Added ${CURRENT_USER} to group 'plugdev'${NC}"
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

# Configure passwordless sudo for multi-user process spawning and systemd service control
SYSTEMCTL_BIN="$(command -v systemctl)"
SUDOERS_TM_FILE="/etc/sudoers.d/task-manager"
TMP_TM_SUDOERS="$(mktemp)"
cat > "${TMP_TM_SUDOERS}" << EOF
Defaults:${CURRENT_USER} !requiretty
${CURRENT_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} restart my-node-app, ${SYSTEMCTL_BIN} start my-node-app, ${SYSTEMCTL_BIN} stop my-node-app, ${SYSTEMCTL_BIN} status my-node-app *, ${SYSTEMCTL_BIN} restart taskmgr-scxd, ${SYSTEMCTL_BIN} status taskmgr-scxd *
${CURRENT_USER} ALL=(ALL) NOPASSWD: /usr/bin/node, /usr/bin/python3, /usr/bin/python, /bin/bash, /bin/sh, /usr/bin/bash, /usr/bin/sh, /bin/ls, /usr/bin/ls, /bin/ping, /usr/bin/ping, /usr/bin/top, /usr/bin/uptime, /bin/cat, /usr/bin/cat, /bin/echo, /usr/bin/echo, /bin/sleep, /usr/bin/sleep, /usr/bin/raspistill, /usr/bin/vcgencmd
EOF
if sudo visudo -cf "${TMP_TM_SUDOERS}" > /dev/null 2>&1; then
  sudo install -m 0440 -o root -g root "${TMP_TM_SUDOERS}" "${SUDOERS_TM_FILE}"
  echo -e "${GREEN}      Configured ${SUDOERS_TM_FILE} for process & service privileges${NC}"
else
  echo -e "${YELLOW}[WARN] visudo validation failed for ${SUDOERS_TM_FILE}; skipping.${NC}"
fi
rm -f "${TMP_TM_SUDOERS}"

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

# 7. Backend .env & NPM Dependencies
echo -e "${BLUE}[7/8] Configuring backend environment and installing dependencies...${NC}"
if [[ ! -f "${BACKEND_DIR}/.env" ]]; then
  GEN_JWT_SECRET="$(openssl rand -hex 32 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(32))')"
  GEN_API_KEY="$(openssl rand -hex 24 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(24))')"
  cat > "${BACKEND_DIR}/.env" << EOF
PORT=5000
HOST=::
NODE_ENV=production

STREAM_DEFAULT_INTERVAL_MS=1000
STREAM_MIN_INTERVAL_MS=200
STREAM_HEARTBEAT_INTERVAL_MS=15000

CORS_ORIGIN=*

RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX_REQUESTS=120
RATE_LIMIT_MUTATION_MAX_REQUESTS=30

DATABASE_FILE=./data/task_manager.db
DATABASE_WAL_MODE=true

ALLOWED_EXECUTABLES=node,python3,python,bash,sh,ls,ping,top,uptime,cat,echo,sleep,raspistill,vcgencmd
ALLOWED_WORKING_DIRS=${USER_HOME},/home,/tmp,/opt/task-manager,/media,/mnt
ALLOWED_STORAGE_DIRS=${USER_HOME},/home,/tmp,/media,/mnt
# Comma-separated read-only File Explorer locations for all signed-in users.
SHARED_STORAGE_DIRS=

LOG_LEVEL=info
LOG_INTERACTIONS=true

API_KEY=${GEN_API_KEY}
JWT_SECRET=${GEN_JWT_SECRET}
JWT_EXPIRATION_HOURS=24
EOF
  chmod 600 "${BACKEND_DIR}/.env"
  echo -e "${GREEN}      Created ${BACKEND_DIR}/.env${NC}"
fi

npm --prefix "${BACKEND_DIR}" install --omit=dev
sudo chown -R "${CURRENT_USER}:${CURRENT_USER}" "${BACKEND_DIR}"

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

# Kernel capabilities to manage files, directories, process signals, niceness, and user identities:
AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_SYS_NICE CAP_KILL CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER CAP_SYS_PTRACE
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_SYS_NICE CAP_KILL CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER CAP_SYS_PTRACE

WorkingDirectory=${BACKEND_DIR}
ExecStart=${NODE_BIN} ${BACKEND_DIR}/server.js

Restart=always
RestartSec=5

Environment=NODE_ENV=production
Environment=PORT=5000
Environment=USER=${CURRENT_USER}
Environment=HOME=${USER_HOME}
Environment=XDG_RUNTIME_DIR=/run/user/${USER_UID}
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${USER_UID}/bus

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable my-node-app.service

if ! sudo systemctl restart my-node-app.service; then
  sudo journalctl -u my-node-app.service -n 30 --no-pager >&2
  exit 1
fi

echo -e "${BLUE}Waiting for the backend health check...${NC}"
HEALTHY=false
for ((attempt = 1; attempt <= 30; attempt++)); do
  if systemctl is-active --quiet my-node-app.service &&
    curl --fail --silent --max-time 2 http://localhost:5000/health >/dev/null; then
    HEALTHY=true
    break
  fi
  sleep 1
done

if [[ "${HEALTHY}" != true ]]; then
  echo -e "${RED}Backend failed to become healthy.${NC}" >&2
  sudo systemctl status my-node-app.service --no-pager >&2 || true
  sudo journalctl -u my-node-app.service -n 30 --no-pager >&2
  exit 1
fi

echo -e "\n${GREEN}======================================================${NC}"
echo -e "${GREEN}  Installation Complete! Service is active.           ${NC}"
echo -e "${GREEN}======================================================${NC}"
sudo systemctl status my-node-app.service --no-pager || true
