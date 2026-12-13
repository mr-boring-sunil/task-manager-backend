#!/usr/bin/env bash
# ==============================================================================
# Raspberry Pi Task Manager — Bluetooth & OBEX Setup Script
# Installs bluez, bluez-obexd, python3-dbus, python3-gi, enables systemd user
# lingering for persistent D-Bus session bus, enables user obex.service, and
# configures BlueZ / OBEX Object Push (00001105) for file send & receive.
# ==============================================================================

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
NC='\033[0m'

if [[ "$(uname -s)" != "Linux" ]]; then
  echo -e "${RED}[ERROR] Bluetooth OBEX setup is only supported on Linux (Raspberry Pi OS / Debian / Ubuntu).${NC}"
  exit 1
fi

TARGET_USER="${1:-${SUDO_USER:-$(whoami)}}"
if ! id "${TARGET_USER}" > /dev/null 2>&1; then
  echo -e "${RED}[ERROR] User '${TARGET_USER}' does not exist.${NC}"
  exit 1
fi

USER_UID="$(id -u "${TARGET_USER}")"
USER_HOME="$(getent passwd "${TARGET_USER}" | cut -d: -f6)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUNTIME_DIR="/run/user/${USER_UID}"
DBUS_ADDR="unix:path=${RUNTIME_DIR}/bus"

echo -e "${BLUE}[BT 1/5] Installing Bluetooth, OBEX, and Python D-Bus packages...${NC}"
sudo apt-get update -y
sudo apt-get install -y bluez bluez-obexd dbus-user-session python3-dbus python3-gi

echo -e "${BLUE}[BT 2/5] Enabling Bluetooth system service and unblocking radio...${NC}"
if getent group bluetooth > /dev/null 2>&1; then
  if ! groups "${TARGET_USER}" | grep -q '\bbluetooth\b'; then
    sudo usermod -aG bluetooth "${TARGET_USER}" || true
  fi
fi
if command -v rfkill > /dev/null 2>&1; then
  sudo rfkill unblock bluetooth || true
fi
sudo systemctl enable --now bluetooth || true
sudo bluetoothctl power on > /dev/null 2>&1 || true

echo -e "${BLUE}[BT 3/5] Enabling systemd user lingering for '${TARGET_USER}' (UID ${USER_UID})...${NC}"
sudo loginctl enable-linger "${TARGET_USER}"
sudo systemctl start "user@${USER_UID}.service" || true

# Wait briefly for user D-Bus session socket to become available
for _ in $(seq 1 10); do
  if [[ -S "${RUNTIME_DIR}/bus" ]]; then
    break
  fi
  sleep 0.5
done

echo -e "${BLUE}[BT 4/5] Enabling user obex.service and preparing inbox directory...${NC}"
if [[ -S "${RUNTIME_DIR}/bus" ]]; then
  sudo -u "${TARGET_USER}" env XDG_RUNTIME_DIR="${RUNTIME_DIR}" DBUS_SESSION_BUS_ADDRESS="${DBUS_ADDR}" \
    systemctl --user daemon-reload || true
  sudo -u "${TARGET_USER}" env XDG_RUNTIME_DIR="${RUNTIME_DIR}" DBUS_SESSION_BUS_ADDRESS="${DBUS_ADDR}" \
    systemctl --user enable --now obex || true
else
  echo -e "${YELLOW}[WARN] Session bus ${RUNTIME_DIR}/bus not active yet; enabling obex.service symlink directly.${NC}"
  sudo -u "${TARGET_USER}" mkdir -p "${USER_HOME}/.config/systemd/user/default.target.wants"
  if [[ -f /usr/lib/systemd/user/obex.service ]]; then
    sudo -u "${TARGET_USER}" ln -sf /usr/lib/systemd/user/obex.service \
      "${USER_HOME}/.config/systemd/user/dbus-org.bluez.obex.service"
  fi
fi

sudo -u "${TARGET_USER}" mkdir -p "${USER_HOME}/bluetooth-inbox"

if [[ -f "${BACKEND_DIR}/engines/scheduling-engine/collectors/obex_agent.py" ]]; then
  chmod +x "${BACKEND_DIR}/engines/scheduling-engine/collectors/obex_agent.py" || true
fi

echo -e "${BLUE}[BT 5/5] Configuring BlueZ OBEX registration & passwordless service refresh...${NC}"
SYSTEMCTL_BIN="$(command -v systemctl)"
SUDOERS_FILE="/etc/sudoers.d/task-manager-bluetooth"
TMP_SUDOERS="$(mktemp)"
echo "${TARGET_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} restart bluetooth" > "${TMP_SUDOERS}"
if sudo visudo -cf "${TMP_SUDOERS}" > /dev/null 2>&1; then
  sudo install -m 0440 -o root -g root "${TMP_SUDOERS}" "${SUDOERS_FILE}"
fi
rm -f "${TMP_SUDOERS}"

# Restart bluetooth after obexd is running to ensure 00001105 (OBEX Object Push) is registered
sudo systemctl restart bluetooth || true
sleep 1
sudo bluetoothctl power on > /dev/null 2>&1 || true

if bluetoothctl show 2>/dev/null | grep -qi "00001105"; then
  echo -e "${GREEN}[BT OK] OBEX Object Push (00001105) registered on adapter.${NC}"
else
  echo -e "${YELLOW}[WARN] OBEX Object Push (00001105) not yet visible in bluetoothctl show; check adapter power or reboot.${NC}"
fi
