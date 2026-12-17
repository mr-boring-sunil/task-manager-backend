#!/usr/bin/env python3
"""
OBEX Object Push (OPP) File Sender via BlueZ D-Bus
Uses org.bluez.obex.Client1 + ObjectPush1 directly on the session D-Bus,
avoiding interactive obexctl stdin timing and quoting issues.
"""

import json
import os
import sys


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def classify_dbus_error(err_str):
    lower = err_str.lower()
    if (
        "unable to find service record" in lower
        or "servicenotfound" in lower
        or "not supported" in lower
        or "profile unavailable" in lower
    ):
        return (
            "SERVICE_UNAVAILABLE",
            'Target device is not accepting Bluetooth File Transfers (OBEX Object Push service unavailable). On Windows PCs, open Bluetooth -> "Receive a file" first. On Android phones, ensure Bluetooth is active and screen unlocked.',
        )
    if (
        "host is down" in lower
        or "page timeout" in lower
        or "connection refused" in lower
        or "timed out" in lower
        or "notready" in lower
    ):
        return (
            "CONNECTION_FAILED",
            "Target device is out of range or Bluetooth is turned off.",
        )
    if "rejected" in lower or "forbidden" in lower or "canceled" in lower:
        return (
            "TRANSFER_REJECTED",
            "OBEX transfer was declined or canceled by the receiving device.",
        )
    return ("TRANSFER_FAILED", f"OBEX transfer failed: {err_str}")


def main():
    if len(sys.argv) < 3:
        emit({"success": False, "code": "INVALID_ARGS", "error": "Usage: obex_send.py <MAC> <FILE_PATH> [TIMEOUT_SEC]"})
        sys.exit(1)

    mac = sys.argv[1].strip().upper()
    file_path = os.path.abspath(sys.argv[2])
    timeout_sec = int(sys.argv[3]) if len(sys.argv) > 3 else 60

    if not os.path.isfile(file_path):
        emit({"success": False, "code": "FILE_NOT_FOUND", "error": f"File not found: {file_path}"})
        sys.exit(1)

    file_size = os.path.getsize(file_path)
    if file_size <= 0:
        emit({
            "success": False,
            "code": "EMPTY_FILE",
            "error": "Cannot send an empty (0-byte) file over Bluetooth OBEX.",
        })
        sys.exit(1)

    try:
        import dbus
        import dbus.mainloop.glib
        from gi.repository import GLib
    except Exception as exc:
        emit({"success": False, "code": "DBUS_UNAVAILABLE", "error": f"Python D-Bus bindings unavailable: {exc}"})
        sys.exit(2)

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)

    try:
        bus = dbus.SessionBus()
        obex_root = bus.get_object("org.bluez.obex", "/org/bluez/obex")
        client = dbus.Interface(obex_root, "org.bluez.obex.Client1")
    except Exception as exc:
        emit({"success": False, "code": "DBUS_UNAVAILABLE", "error": f"org.bluez.obex session bus unavailable: {exc}"})
        sys.exit(2)

    session_path = None
    loop = GLib.MainLoop()
    result_holder = {"done": False, "payload": None}
    target_transfer_path = {"path": None}

    def finish(payload):
        if result_holder["done"]:
            return
        result_holder["done"] = True
        result_holder["payload"] = payload
        if loop.is_running():
            loop.quit()

    def on_properties_changed(interface, changed, invalidated, obj_path=None):
        if not obj_path or not target_transfer_path["path"]:
            return
        if str(obj_path) != target_transfer_path["path"]:
            return
        if "Status" not in changed:
            return
        status = str(changed["Status"]).lower()
        if status == "complete":
            finish({
                "success": True,
                "mac": mac,
                "fileName": os.path.basename(file_path),
                "bytesTransferred": file_size,
            })
        elif status == "error":
            err_msg = str(changed.get("Error", "Transfer error"))
            code, human = classify_dbus_error(err_msg)
            finish({
                "success": False,
                "mac": mac,
                "code": code,
                "error": human if code != "TRANSFER_FAILED" else "OBEX transfer failed or was rejected by the receiving device.",
                "detail": err_msg,
            })

    bus.add_signal_receiver(
        on_properties_changed,
        signal_name="PropertiesChanged",
        dbus_interface="org.freedesktop.DBus.Properties",
        arg0="org.bluez.obex.Transfer1",
        path_keyword="obj_path",
    )

    try:
        session_path = str(client.CreateSession(mac, {"Target": "opp"}))
    except dbus.exceptions.DBusException as exc:
        err_text = f"{exc.get_dbus_name() or ''} {exc.get_dbus_message() or str(exc)}"
        code, human = classify_dbus_error(err_text)
        emit({"success": False, "mac": mac, "code": code, "error": human, "detail": err_text.strip()})
        sys.exit(1)

    try:
        session_obj = bus.get_object("org.bluez.obex", session_path)
        opp = dbus.Interface(session_obj, "org.bluez.obex.ObjectPush1")
        transfer_path, props = opp.SendFile(file_path)
        target_transfer_path["path"] = str(transfer_path)

        initial_status = str(props.get("Status", "")).lower()
        if initial_status == "complete":
            finish({
                "success": True,
                "mac": mac,
                "fileName": os.path.basename(file_path),
                "bytesTransferred": file_size,
            })
        elif initial_status == "error":
            finish({
                "success": False,
                "mac": mac,
                "code": "TRANSFER_REJECTED",
                "error": "OBEX transfer failed or was rejected by the receiving device.",
            })
        else:
            def on_timeout():
                finish({
                    "success": False,
                    "mac": mac,
                    "code": "TIMEOUT",
                    "error": f"File transfer timed out ({timeout_sec}s). Ensure the target device accepted the incoming file prompt.",
                })
                return False

            GLib.timeout_add_seconds(timeout_sec, on_timeout)
            loop.run()
    except dbus.exceptions.DBusException as exc:
        err_text = f"{exc.get_dbus_name() or ''} {exc.get_dbus_message() or str(exc)}"
        code, human = classify_dbus_error(err_text)
        finish({"success": False, "mac": mac, "code": code, "error": human, "detail": err_text.strip()})
    finally:
        if session_path:
            try:
                client.RemoveSession(session_path)
            except Exception:
                pass

    payload = result_holder["payload"] or {
        "success": False,
        "mac": mac,
        "code": "TRANSFER_FAILED",
        "error": "OBEX transfer ended unexpectedly.",
    }
    emit(payload)
    sys.exit(0 if payload.get("success") else 1)


if __name__ == "__main__":
    main()
