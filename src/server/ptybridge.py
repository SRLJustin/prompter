"""Run a command in a pseudo-terminal and relay it over stdio.

Usage: ptybridge.py COLS ROWS CMD [ARGS...]
stdin  -> pty input
pty    -> stdout
fd 3   <- resize requests, one "COLS ROWS" line each
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    cmd = sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            sys.stderr.write(f"exec failed: {e}\n")
            os._exit(127)
    set_size(master, cols, rows)
    os.kill(pid, signal.SIGWINCH)

    stdin = sys.stdin.fileno()
    stdout = sys.stdout.fileno()
    ctl = 3
    try:
        os.fstat(ctl)
    except OSError:
        ctl = None
    ctl_buf = b""
    fds = [master, stdin] + ([ctl] if ctl is not None else [])
    while True:
        try:
            ready, _, _ = select.select(fds, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            os.write(stdout, data)
        if stdin in ready:
            data = os.read(stdin, 65536)
            if not data:
                fds.remove(stdin)
            else:
                os.write(master, data)
        if ctl is not None and ctl in ready:
            data = os.read(ctl, 4096)
            if not data:
                fds.remove(ctl)
            else:
                ctl_buf += data
                while b"\n" in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b"\n", 1)
                    try:
                        c, r = (int(x) for x in line.split())
                        set_size(master, c, r)
                    except (ValueError, OSError):
                        pass
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status))


if __name__ == "__main__":
    main()
