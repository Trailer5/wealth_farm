"""Runs a command with network access through the host egress proxy.

The sandbox has no network interfaces of its own. This listens on 127.0.0.1:PORT inside the sandbox,
relays each connection to the proxy's Unix socket, and runs the command until it exits.
Usage: egress-forwarder.py SOCKET PORT -- COMMAND...
"""

import os
import signal
import socket
import subprocess
import sys
import threading


def pump(source, target):
    try:
        while True:
            data = source.recv(65536)
            if not data:
                break
            target.sendall(data)
    except OSError:
        pass
    finally:
        for sock, how in ((target, socket.SHUT_WR), (source, socket.SHUT_RD)):
            try:
                sock.shutdown(how)
            except OSError:
                pass


def relay(client, socket_path):
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.connect(socket_path)
    except OSError:
        client.close()
        upstream.close()
        return
    backward = threading.Thread(target=pump, args=(upstream, client), daemon=True)
    backward.start()
    pump(client, upstream)
    backward.join()
    client.close()
    upstream.close()


def serve(listener, socket_path):
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            return
        threading.Thread(target=relay, args=(client, socket_path), daemon=True).start()


def main():
    persistent = len(sys.argv) == 4 and sys.argv[3] == "--init"
    if not persistent and (len(sys.argv) < 5 or sys.argv[3] != "--"):
        sys.stderr.write("usage: egress-forwarder.py SOCKET PORT -- COMMAND...\n")
        return 2
    socket_path, port, command = sys.argv[1], int(sys.argv[2]), sys.argv[4:]
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", port))
    listener.listen(64)
    if persistent:
        signal.signal(signal.SIGCHLD, signal.SIG_IGN)
        os.write(3, b"ready")
        os.close(3)
        serve(listener, socket_path)
        return 0
    threading.Thread(target=serve, args=(listener, socket_path), daemon=True).start()
    child = subprocess.Popen(command)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda number, _frame: child.send_signal(number))
    code = child.wait()
    return 128 - code if code < 0 else code


if __name__ == "__main__":
    os._exit(main())
