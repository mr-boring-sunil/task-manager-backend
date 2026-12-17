#!/usr/bin/env python3
"""
OBEX Agent for Raspberry Pi Task Manager
Listens for incoming Bluetooth OBEX Object Push (OPP) transfer requests and
delegates the Accept / Reject authorization decision to the Task Manager application.
"""

import sys
import os
import json
import signal
import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

AGENT_PATH = "/org/bluez/obex/task_manager_agent"
INBOX_DIR = os.path.expanduser(os.environ.get("BLUETOOTH_INBOX_DIR", "~/bluetooth-inbox"))
REQUEST_TIMEOUT_SEC = 60


def unique_target_path(inbox_dir, safe_name):
    """Return a non-colliding path inside inbox_dir so repeated transfers never overwrite or collide."""
    candidate = os.path.join(inbox_dir, safe_name)
    if not os.path.exists(candidate):
        return candidate
    stem, ext = os.path.splitext(safe_name)
    counter = 1
    while True:
        alt = os.path.join(inbox_dir, f"{stem} ({counter}){ext}")
        if not os.path.exists(alt):
            return alt
        counter += 1


def cleanup_empty_file(path):
    """Remove empty 0-byte placeholder left behind by a failed/timed-out OBEX transfer."""
    try:
        if path and os.path.isfile(path) and os.path.getsize(path) == 0:
            os.unlink(path)
    except Exception:
        pass

class ObexAgent(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, path)
        self.bus = bus
        self.pending = {}
        self.active_transfers = {}
        self.req_counter = 0
        try:
            self.sys_bus = dbus.SystemBus()
        except Exception:
            self.sys_bus = None
        try:
            self.bus.add_signal_receiver(
                self._on_transfer_properties_changed,
                signal_name="PropertiesChanged",
                dbus_interface="org.freedesktop.DBus.Properties",
                arg0="org.bluez.obex.Transfer1",
                path_keyword="obj_path",
            )
        except Exception as e:
            sys.stderr.write(f"[OBEX Agent] Could not watch Transfer1 PropertiesChanged: {e}\n")
            sys.stderr.flush()

    def _on_transfer_properties_changed(self, interface, changed, invalidated, obj_path=None):
        if not obj_path:
            return
        tpath = str(obj_path)
        meta = self.active_transfers.get(tpath)
        if not meta:
            return
        status = str(changed.get("Status", "")).lower()
        if status == "complete":
            self.active_transfers.pop(tpath, None)
            target = meta.get("targetPath")
            size = meta.get("size", 0)
            try:
                if target and os.path.isfile(target):
                    size = os.path.getsize(target)
            except Exception:
                pass
            sys.stdout.write(json.dumps({
                "type": "TRANSFER_COMPLETED",
                "id": meta["id"],
                "path": target,
                "name": meta.get("name"),
                "size": size,
                "deviceMac": meta.get("deviceMac"),
                "deviceName": meta.get("deviceName"),
            }) + "\n")
            sys.stdout.flush()
        elif status == "error":
            self.active_transfers.pop(tpath, None)
            cleanup_empty_file(meta.get("targetPath"))
            sys.stdout.write(json.dumps({
                "type": "TRANSFER_FAILED",
                "id": meta["id"],
                "error": "OBEX transfer failed before completion",
            }) + "\n")
            sys.stdout.flush()

    def _get_device_name(self, mac):
        """Lookup friendly device name from BlueZ system bus if available."""
        if not self.sys_bus:
            return mac
        try:
            manager = dbus.Interface(
                self.sys_bus.get_object("org.bluez", "/"),
                "org.freedesktop.DBus.ObjectManager"
            )
            objects = manager.GetManagedObjects()
            for obj_path, ifaces in objects.items():
                if "org.bluez.Device1" in ifaces:
                    dev_props = ifaces["org.bluez.Device1"]
                    if str(dev_props.get("Address", "")).upper() == mac.upper():
                        return str(dev_props.get("Alias", dev_props.get("Name", mac)))
        except Exception:
            pass
        return mac

    @dbus.service.method("org.bluez.obex.Agent1", in_signature="o", out_signature="s", async_callbacks=("return_cb", "error_cb"))
    def AuthorizePush(self, transfer_path, return_cb, error_cb):
        try:
            transfer_obj = self.bus.get_object("org.bluez.obex", transfer_path)
            props_iface = dbus.Interface(transfer_obj, "org.freedesktop.DBus.Properties")
            props = props_iface.GetAll("org.bluez.obex.Transfer1")

            raw_name = str(props.get("Name", "received_file"))
            # Sanitize file name
            safe_name = os.path.basename(raw_name).replace("..", "_") or "received_file"
            size = int(props.get("Size", 0))
            mime_type = str(props.get("Type", "application/octet-stream"))
            session_path = props.get("Session")

            session_obj = self.bus.get_object("org.bluez.obex", session_path)
            session_props_iface = dbus.Interface(session_obj, "org.freedesktop.DBus.Properties")
            session_props = session_props_iface.GetAll("org.bluez.obex.Session1")

            destination_mac = str(session_props.get("Destination", "UNKNOWN")).upper()
            device_name = self._get_device_name(destination_mac)

            self.req_counter += 1
            req_id = f"trans_{GLib.get_real_time()}_{self.req_counter}"

            # Timeout handler: cancel transfer if user doesn't respond within REQUEST_TIMEOUT_SEC
            def on_timeout():
                if req_id in self.pending:
                    sys.stderr.write(f"[OBEX Agent] Request {req_id} timed out waiting for user response.\n")
                    sys.stderr.flush()
                    _, err_cb, tdata, _ = self.pending.pop(req_id)
                    cleanup_empty_file(tdata.get("targetPath"))
                    try:
                        err_cb(dbus.exceptions.DBusException("Transfer authorization timed out", name="org.bluez.obex.Error.Canceled"))
                    except Exception:
                        pass
                    sys.stdout.write(json.dumps({"type": "TRANSFER_TIMEOUT", "id": req_id}) + "\n")
                    sys.stdout.flush()
                return False

            timer_id = GLib.timeout_add_seconds(REQUEST_TIMEOUT_SEC, on_timeout)

            # Destination target path in inbox (deduplicated)
            os.makedirs(INBOX_DIR, exist_ok=True)
            target_path = unique_target_path(INBOX_DIR, safe_name)

            transfer_data = {
                "id": req_id,
                "transferPath": str(transfer_path),
                "name": safe_name,
                "size": size,
                "type": mime_type,
                "deviceMac": destination_mac,
                "deviceName": device_name,
                "targetPath": target_path,
                "timeoutSec": REQUEST_TIMEOUT_SEC,
            }

            self.pending[req_id] = (return_cb, error_cb, transfer_data, timer_id)

            # Emit incoming request to Task Manager Node.js backend
            sys.stdout.write(json.dumps({"type": "INCOMING_REQUEST", "data": transfer_data}) + "\n")
            sys.stdout.flush()

        except Exception as err:
            sys.stderr.write(f"[OBEX Agent] AuthorizePush error: {err}\n")
            sys.stderr.flush()
            error_cb(dbus.exceptions.DBusException(f"Authorization error: {err}", name="org.bluez.obex.Error.Failed"))

    @dbus.service.method("org.bluez.obex.Agent1", in_signature="", out_signature="")
    def Cancel(self):
        sys.stdout.write(json.dumps({"type": "TRANSFER_CANCELLED"}) + "\n")
        sys.stdout.flush()

    @dbus.service.method("org.bluez.obex.Agent1", in_signature="", out_signature="")
    def Release(self):
        sys.stdout.write(json.dumps({"type": "AGENT_RELEASED"}) + "\n")
        sys.stdout.flush()

    def handle_decision(self, req_id, decision, custom_target_path=None):
        """Process user decision (accept / reject) received from Task Manager."""
        if req_id not in self.pending:
            return False

        ret_cb, err_cb, data, timer_id = self.pending.pop(req_id)
        GLib.source_remove(timer_id)

        if decision == "accept":
            target = custom_target_path or data["targetPath"]
            try:
                self.active_transfers[str(data["transferPath"])] = {
                    "id": req_id,
                    "targetPath": target,
                    "name": data.get("name"),
                    "size": data.get("size", 0),
                    "deviceMac": data.get("deviceMac"),
                    "deviceName": data.get("deviceName"),
                }
                ret_cb(target)
                sys.stdout.write(json.dumps({"type": "DECISION_APPLIED", "id": req_id, "decision": "accept", "path": target}) + "\n")
                sys.stdout.flush()
                return True
            except Exception as e:
                sys.stderr.write(f"[OBEX Agent] Failed to execute accept callback: {e}\n")
                sys.stderr.flush()
                return False
        else:
            try:
                err_cb(dbus.exceptions.DBusException("Transfer rejected by user", name="org.bluez.obex.Error.Rejected"))
                sys.stdout.write(json.dumps({"type": "DECISION_APPLIED", "id": req_id, "decision": "reject"}) + "\n")
                sys.stdout.flush()
                return True
            except Exception as e:
                sys.stderr.write(f"[OBEX Agent] Failed to execute reject callback: {e}\n")
                sys.stderr.flush()
                return False

def setup_stdin_channel(agent, loop):
    """Asynchronously monitor stdin lines from Node.js process using GLib IO watch."""
    channel = GLib.IOChannel.unix_new(sys.stdin.fileno())

    def on_stdin_input(source, condition):
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            sys.stderr.write("[OBEX Agent] Parent process closed stdin. Exiting loop.\n")
            loop.quit()
            return False

        line = source.readline()
        if not line:
            loop.quit()
            return False

        try:
            msg = json.loads(line.strip())
            msg_type = msg.get("type")
            if msg_type == "DECISION":
                req_id = msg.get("id")
                decision = msg.get("decision", "reject")
                custom_path = msg.get("targetPath")
                agent.handle_decision(req_id, decision, custom_path)
            elif msg_type == "PING":
                sys.stdout.write(json.dumps({"type": "PONG"}) + "\n")
                sys.stdout.flush()
        except Exception as e:
            sys.stderr.write(f"[OBEX Agent] Failed to parse input line: {e}\n")
            sys.stderr.flush()

        return True

    GLib.io_add_watch(channel, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin_input)

def main():
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    try:
        session_bus = dbus.SessionBus()
    except Exception as e:
        sys.stderr.write(f"[OBEX Agent] Fatal: Could not connect to D-Bus session bus: {e}\n")
        sys.exit(1)

    agent = ObexAgent(session_bus, AGENT_PATH)

    def register_agent():
        try:
            obex_obj = session_bus.get_object("org.bluez.obex", "/org/bluez/obex")
            manager = dbus.Interface(obex_obj, "org.bluez.obex.AgentManager1")
            manager.RegisterAgent(AGENT_PATH)
            sys.stdout.write(json.dumps({"type": "AGENT_READY", "path": AGENT_PATH}) + "\n")
            sys.stdout.flush()
            return True
        except Exception as e:
            sys.stderr.write(f"[OBEX Agent] RegisterAgent failed (obexd might not be ready yet): {e}\n")
            sys.stderr.flush()
            return False

    # Attempt initial registration
    register_agent()

    # Re-register if obexd restarts or acquires name
    def on_name_owner_changed(name, old_owner, new_owner):
        if name == "org.bluez.obex" and new_owner:
            sys.stderr.write("[OBEX Agent] org.bluez.obex appeared, re-registering agent...\n")
            sys.stderr.flush()
            register_agent()

    try:
        session_bus.add_signal_receiver(
            on_name_owner_changed,
            signal_name="NameOwnerChanged",
            dbus_interface="org.freedesktop.DBus"
        )
    except Exception as e:
        sys.stderr.write(f"[OBEX Agent] Failed to subscribe to NameOwnerChanged: {e}\n")
        sys.stderr.flush()

    loop = GLib.MainLoop()

    def handle_signal(*args):
        try:
            obex_obj = session_bus.get_object("org.bluez.obex", "/org/bluez/obex")
            manager = dbus.Interface(obex_obj, "org.bluez.obex.AgentManager1")
            manager.UnregisterAgent(AGENT_PATH)
        except Exception:
            pass
        loop.quit()

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    setup_stdin_channel(agent, loop)

    try:
        loop.run()
    finally:
        try:
            obex_obj = session_bus.get_object("org.bluez.obex", "/org/bluez/obex")
            manager = dbus.Interface(obex_obj, "org.bluez.obex.AgentManager1")
            manager.UnregisterAgent(AGENT_PATH)
        except Exception:
            pass

if __name__ == "__main__":
    main()
