#!/usr/bin/env python3
"""Offswamp remote runner: one structured request, executed without a shell.

The controller installs this file on the target and verifies it by sha256
before use (design/remote-execution.md). Every invocation then sends a
constant command string, ``python3 <runner path>``, and carries all dynamic
data on the channel instead of in shell source.

Wire protocol, version 1:

  stdin   u32be length | JSON request | remaining bytes (child stdin)
  stdout  child stdout, streamed
  stderr  child stderr, streamed, then one result trailer

The trailer is ``b"\\0offswamp:" + nonce + b":" + result JSON + b"\\n"``.
The nonce comes from the request, so child output cannot be mistaken for
the trailer.

Request fields::

  v         int, must equal RUNNER_VERSION
  nonce     str, no ":" or NUL bytes
  argv      list[str]   -- child argv; a "{0}" word is the staged script
                           path when the request carries a script
  script    str         -- optional; written to a private temp file whose
                           path replaces every "{0}" word in argv
  env       {name: value} overlaid on an explicit base environment
  cwd       str         -- working directory of the child
  umask     str         -- octal process mask, e.g. "027"
  stdin     str         -- written to the child stdin before the channel tail
  timeoutMs int         -- kills the child past this wall-clock limit

Result fields: ``v``, ``exitCode``, ``signal``, ``timedOut``, and ``error``
when the runner could not run the request. The runner exits 0 whenever it
delivered a trailer; the controller trusts the trailer, not the exit status.

Stdlib only; the targets run Python 3.11 or newer.
"""

from __future__ import annotations

import json
import os
import pwd
import re
import subprocess
import sys
import tempfile
import threading

RUNNER_VERSION = 2
TRAILER_PREFIX = b"\0offswamp:"
MAX_REQUEST_BYTES = 16 * 1024 * 1024

# The base environment is built, not inherited: sudo resets the environment,
# so an inherited base would change HOME and PATH silently between a
# privileged and an unprivileged profile (design/remote-execution.md).
BASE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
BASE_LANG = "C.UTF-8"
# The argv word the controller uses as the placeholder for the staged
# script path. The controller resolves preset interpreters (bash, sh,
# python) into argv templates; the runner only stages and substitutes.
SCRIPT_PLACEHOLDER = "{0}"

ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
UMASK_RE = re.compile(r"^[0-7]{1,4}$")


class ProtocolError(Exception):
    """The request could not be read; no trailer can be sent."""


class RequestError(Exception):
    """The request is malformed; reported through the result trailer."""


def read_exact(fd: int, count: int) -> bytes:
    """Read exactly ``count`` bytes from ``fd``; short read means EOF."""
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        chunk = os.read(fd, min(remaining, 65536))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_request(fd: int) -> bytes:
    header = read_exact(fd, 4)
    if len(header) < 4:
        raise ProtocolError("request header truncated")
    length = int.from_bytes(header, "big")
    if length <= 0 or length > MAX_REQUEST_BYTES:
        raise ProtocolError(f"request length {length} out of bounds")
    body = read_exact(fd, length)
    if len(body) < length:
        raise ProtocolError("request body truncated")
    return body


def parse_request(raw: bytes) -> dict:
    """Read the envelope: JSON, protocol version, and the trusted nonce."""
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ProtocolError(f"request is not valid JSON: {error}") from error
    if not isinstance(request, dict):
        raise ProtocolError("request must be a JSON object")

    version = request.get("v")
    if version != RUNNER_VERSION:
        raise ProtocolError(
            "protocol version mismatch: request carries "
            f"{version!r}, runner supports {RUNNER_VERSION}"
        )

    nonce = request.get("nonce")
    if (
        not isinstance(nonce, str)
        or not nonce
        or ":" in nonce
        or "\0" in nonce
    ):
        raise ProtocolError("request needs a nonce without ':' or NUL bytes")

    return request


def validate_request(request: dict) -> None:
    """Field validation; the nonce is trusted, so errors get a trailer."""
    argv = request.get("argv")
    if (
        not isinstance(argv, list)
        or not argv
        or not all(isinstance(word, str) for word in argv)
        or not argv[0]
    ):
        raise RequestError(
            "argv must be a non-empty list of strings with a non-empty "
            "program"
        )

    script = request.get("script")
    if script is not None and (not isinstance(script, str) or not script):
        raise RequestError("script must be a non-empty string")
    has_placeholder = SCRIPT_PLACEHOLDER in argv
    if script is not None and not has_placeholder:
        raise RequestError(
            'argv needs a "{0}" word when the request carries a script'
        )
    if script is None and has_placeholder:
        raise RequestError('a "{0}" word in argv needs a script')

    env = request.get("env")
    if env is not None:
        if not isinstance(env, dict):
            raise RequestError("env must be an object of strings")
        for name, value in env.items():
            if not isinstance(name, str) or not isinstance(value, str):
                raise RequestError("env must be an object of strings")
            if not ENV_NAME_RE.match(name):
                raise RequestError(f"invalid environment variable name: {name}")

    cwd = request.get("cwd")
    if cwd is not None and (not isinstance(cwd, str) or not cwd):
        raise RequestError("cwd must be a non-empty string")

    umask = request.get("umask")
    if umask is not None:
        if not isinstance(umask, str) or not UMASK_RE.match(umask):
            raise RequestError(
                "umask must be an octal string from 0 through 0777"
            )
        if int(umask, 8) > 0o777:
            raise RequestError(
                "umask must be an octal string from 0 through 0777"
            )

    stdin_text = request.get("stdin")
    if stdin_text is not None and not isinstance(stdin_text, str):
        raise RequestError("stdin must be a string")

    timeout_ms = request.get("timeoutMs")
    if timeout_ms is not None and (
        not isinstance(timeout_ms, int)
        or isinstance(timeout_ms, bool)
        or timeout_ms < 0
    ):
        raise RequestError("timeoutMs must be a non-negative integer")


def child_environment(request_env: dict | None) -> dict[str, str]:
    """Explicit base from the passwd entry, overlaid with the request env."""
    entry = pwd.getpwuid(os.getuid())
    env = {
        "HOME": entry.pw_dir,
        "USER": entry.pw_name,
        "LOGNAME": entry.pw_name,
        "SHELL": entry.pw_shell,
        "PATH": BASE_PATH,
        "LANG": BASE_LANG,
    }
    if request_env:
        env.update(request_env)
    return env


def error_result(message: str) -> dict:
    return {
        "v": RUNNER_VERSION,
        "exitCode": None,
        "signal": None,
        "timedOut": False,
        "error": message,
    }


def forward(source, sink) -> None:
    """Stream one child pipe to one of our standard streams until EOF."""
    try:
        while True:
            chunk = source.read(65536)
            if not chunk:
                break
            sink.write(chunk)
            sink.flush()
    except (OSError, ValueError):
        # A consumer that went away ends the forwarding; the child's own
        # exit status is the result, not the pipe error.
        pass


def execute(request: dict) -> dict:
    argv = request["argv"]
    script = request.get("script")
    staged: str | None = None
    if script is not None:
        # A private file, not a pipe: interpreters expect seekable input,
        # and a pipe would need a concurrent writer past its buffer. The
        # file lives for the duration of the child and is removed after it.
        descriptor, staged = tempfile.mkstemp(prefix="offswamp-script-")
        with os.fdopen(descriptor, "w", encoding="utf-8") as stage:
            stage.write(script)
        argv = [
            staged if word == SCRIPT_PLACEHOLDER else word for word in argv
        ]
    try:
        return run_child(argv, request)
    finally:
        if staged is not None:
            os.unlink(staged)


def run_child(argv: list[str], request: dict) -> dict:
    env = child_environment(request.get("env"))
    cwd = request.get("cwd")
    umask = request.get("umask")

    previous_umask = os.umask(int(umask, 8)) if umask is not None else None
    try:
        process = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=cwd,
            bufsize=0,
        )
    except OSError as failure:
        # A missing program or an unreadable cwd is an answer, not a crash.
        return error_result(f"{argv[0]}: {failure.strerror or failure}")
    finally:
        if previous_umask is not None:
            # The child inherited the mask at fork; the runner keeps its own.
            os.umask(previous_umask)

    timed_out = threading.Event()
    timer: threading.Timer | None = None

    def expire() -> None:
        timed_out.set()
        try:
            process.kill()
        except OSError:
            pass

    timeout_ms = request.get("timeoutMs")
    if timeout_ms:
        timer = threading.Timer(timeout_ms / 1000, expire)
        timer.daemon = True
        timer.start()

    stdout_thread = threading.Thread(
        target=forward, args=(process.stdout, sys.stdout.buffer)
    )
    stderr_thread = threading.Thread(
        target=forward, args=(process.stderr, sys.stderr.buffer)
    )
    stdout_thread.start()
    stderr_thread.start()

    child_stdin = process.stdin
    try:
        stdin_text = request.get("stdin")
        if stdin_text:
            child_stdin.write(stdin_text.encode("utf-8"))
        # The channel tail streams into the child until the channel ends.
        while True:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            child_stdin.write(chunk)
    except (BrokenPipeError, OSError):
        # The child exited without reading all of its stdin.
        pass
    finally:
        try:
            child_stdin.close()
        except (BrokenPipeError, OSError):
            pass

    exit_code = process.wait()
    if timer is not None:
        timer.cancel()
    stdout_thread.join()
    stderr_thread.join()

    if timed_out.is_set():
        return {
            "v": RUNNER_VERSION,
            "exitCode": None,
            "signal": None,
            "timedOut": True,
        }
    if exit_code >= 0:
        return {
            "v": RUNNER_VERSION,
            "exitCode": exit_code,
            "signal": None,
            "timedOut": False,
        }
    return {
        "v": RUNNER_VERSION,
        "exitCode": None,
        "signal": signal.Signals(-exit_code).name,
        "timedOut": False,
    }


def write_trailer(nonce: str, result: dict) -> None:
    payload = json.dumps(result, separators=(",", ":")).encode("utf-8")
    sys.stderr.buffer.write(
        TRAILER_PREFIX + nonce.encode("utf-8") + b":" + payload + b"\n"
    )
    sys.stderr.buffer.flush()


def main() -> int:
    try:
        request = parse_request(read_request(0))
    except ProtocolError as error:
        # Without a parsed request there is no trusted nonce, so no trailer.
        sys.stderr.write(f"offswamp runner: {error}\n")
        return 2
    try:
        validate_request(request)
        result = execute(request)
    except RequestError as error:
        result = error_result(str(error))
    write_trailer(request["nonce"], result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
