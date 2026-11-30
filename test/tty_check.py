import os
import pty
import select
import signal
import sys
import time

binary, project = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(project)
    os.execve(binary, [binary], os.environ)

buffer = b""
status = None
try:
    def wait_for(text):
        global buffer
        deadline = time.monotonic() + 10
        while text not in buffer and time.monotonic() < deadline:
            if select.select([fd], [], [], 0.1)[0]:
                buffer += os.read(fd, 4096)
        if text not in buffer:
            raise RuntimeError(f"Missing {text!r}; output: {buffer!r}")

    wait_for(b"TTY_READY")
    os.write(fd, b"hello\n")
    wait_for(b"RECEIVED:hello")
    os.write(fd, b"\x03")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            break
        time.sleep(0.05)
    else:
        raise RuntimeError("Launcher did not exit after Ctrl-C")
    if os.waitstatus_to_exitcode(status) != 130:
        raise RuntimeError(f"Unexpected exit status {os.waitstatus_to_exitcode(status)}; output: {buffer!r}")
finally:
    if status is None:
        try:
            os.kill(pid, signal.SIGTERM)
            os.waitpid(pid, 0)
        except ProcessLookupError:
            pass
    os.close(fd)
