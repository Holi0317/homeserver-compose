"""Wire-protocol tests for offswamp_runner.py.

Every test drives the runner as a real subprocess and speaks the channel
protocol, so the assertions cover the exact bytes the controller exchanges
with the target.
"""

from __future__ import annotations

import json
import os
import pwd
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

RUNNER = Path(__file__).with_name("offswamp_runner.py")
TRAILER_PREFIX = b"\0offswamp:"


class Run:
    def __init__(
        self,
        exit_code: int,
        stdout: bytes,
        stderr: bytes,
        result: dict,
    ) -> None:
        self.exit_code = exit_code
        self.stdout = stdout
        self.stderr = stderr
        self.result = result


def invoke(request: dict, channel: bytes = b"") -> Run:
    nonce = request["nonce"]
    payload = json.dumps(request).encode("utf-8")
    header = len(payload).to_bytes(4, "big")
    process = subprocess.run(
        [sys.executable, str(RUNNER)],
        input=header + payload + channel,
        capture_output=True,
        timeout=60,
    )
    marker = TRAILER_PREFIX + nonce.encode("utf-8") + b":"
    index = process.stderr.rfind(marker)
    if index == -1:
        raise AssertionError(
            "no result trailer in stderr:\n" + repr(process.stderr)
        )
    result = json.loads(process.stderr[index + len(marker) :])
    stderr = process.stderr[:index]
    return Run(process.returncode, process.stdout, stderr, result)


def base_request(**overrides) -> dict:
    request: dict = {"v": 1, "nonce": "n0nce"}
    request.update(overrides)
    return request


class ArgvMode(unittest.TestCase):
    def test_no_shell_interprets_arguments_literally(self) -> None:
        value = "$(id); rm -rf / 'quoted' `whoami`"
        run = invoke(
            base_request(argv=["printf", "%s", value]), channel=b""
        )
        self.assertEqual(run.stdout, value.encode("utf-8"))
        self.assertEqual(run.result["exitCode"], 0)
        self.assertFalse(run.result["timedOut"])
        self.assertEqual(run.exit_code, 0)

    def test_hostile_argument_stays_data(self) -> None:
        run = invoke(
            base_request(argv=["printf", "%s", "--flag=value; $(boom)"])
        )
        self.assertEqual(run.stdout, b"--flag=value; $(boom)")

    def test_exit_code_propagates(self) -> None:
        run = invoke(base_request(argv=["/bin/sh", "-c", "exit 7"]))
        self.assertEqual(run.result["exitCode"], 7)
        self.assertEqual(run.exit_code, 0)

    def test_signal_propagates(self) -> None:
        run = invoke(
            base_request(
                argv=[
                    sys.executable,
                    "-c",
                    "import os, signal; "
                    "os.kill(os.getpid(), signal.SIGTERM)",
                ]
            )
        )
        self.assertIsNone(run.result["exitCode"])
        self.assertEqual(run.result["signal"], "SIGTERM")

    def test_missing_program_reports_an_error_result(self) -> None:
        run = invoke(base_request(argv=["/nonexistent/offswamp-probe"]))
        self.assertIsNone(run.result["exitCode"])
        self.assertIn("No such file", run.result.get("error", ""))
        self.assertEqual(run.exit_code, 0)


class ScriptMode(unittest.TestCase):
    def test_env_reaches_the_child_without_ssh_env_requests(self) -> None:
        run = invoke(
            base_request(
                script='printf "%s" "$GREETING"',
                env={"GREETING": "héllo wörld"},
            )
        )
        self.assertEqual(run.stdout, "héllo wörld".encode("utf-8"))

    def test_requested_env_overlays_the_base(self) -> None:
        run = invoke(
            base_request(script='printf "%s" "$PATH"', env={"PATH": "/custom"})
        )
        self.assertEqual(run.stdout, b"/custom")


class Environment(unittest.TestCase):
    def test_base_comes_from_the_passwd_entry(self) -> None:
        entry = pwd.getpwuid(os.getuid())
        run = invoke(
            base_request(script='printf "%s|%s" "$HOME" "$USER"')
        )
        self.assertEqual(
            run.stdout,
            f"{entry.pw_dir}|{entry.pw_name}".encode("utf-8"),
        )

    def test_base_is_not_inherited_from_the_runner(self) -> None:
        inherited = dict(os.environ)
        inherited["OFFSWAMP_TEST_INHERITED"] = "leaked"
        payload = json.dumps(base_request(script="printf %s "
            '"${OFFSWAMP_TEST_INHERITED:-no}"')).encode()
        process = subprocess.run(
            [sys.executable, str(RUNNER)],
            input=len(payload).to_bytes(4, "big") + payload,
            capture_output=True,
            timeout=60,
            env=inherited,
        )
        self.assertIn(b"no", process.stdout)

    def test_env_name_is_validated(self) -> None:
        run = invoke(base_request(script="true", env={"bad-name": "x"}))
        self.assertIn("invalid environment variable name", run.result["error"])


class WorkingDirectoryAndUmask(unittest.TestCase):
    def test_cwd_is_applied(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            run = invoke(
                base_request(
                    argv=[
                        sys.executable,
                        "-c",
                        "import sys; sys.stdout.write(__import__('os')"
                        ".getcwd())",
                    ],
                    cwd=directory,
                )
            )
            self.assertEqual(run.stdout.decode("utf-8"), os.path.realpath(directory))

    def test_missing_cwd_reports_an_error_result(self) -> None:
        run = invoke(
            base_request(argv=["true"], cwd="/nonexistent/offswamp-dir")
        )
        self.assertIn("No such file", run.result.get("error", ""))

    def test_umask_is_applied_to_the_child(self) -> None:
        run = invoke(
            base_request(
                argv=[
                    sys.executable,
                    "-c",
                    "import os, sys; sys.stdout.write(oct(os.umask(0)))",
                ],
                umask="027",
            )
        )
        self.assertEqual(run.stdout, b"0o27")


class Stdin(unittest.TestCase):
    def test_channel_tail_streams_to_the_child(self) -> None:
        payload = "streaming é bytes".encode("utf-8")
        run = invoke(base_request(argv=["cat"]), channel=payload)
        self.assertEqual(run.stdout, payload)

    def test_request_stdin_precedes_the_channel_tail(self) -> None:
        run = invoke(
            base_request(argv=["cat"], stdin="from-request\n"),
            channel=b"from-channel",
        )
        self.assertEqual(run.stdout, b"from-request\nfrom-channel")

    def test_stdin_closes_when_the_channel_ends(self) -> None:
        run = invoke(base_request(argv=["cat"]), channel=b"")
        self.assertEqual(run.stdout, b"")
        self.assertEqual(run.result["exitCode"], 0)


class Trailer(unittest.TestCase):
    def test_child_output_cannot_impersonate_the_trailer(self) -> None:
        run = invoke(
            base_request(
                argv=[
                    "/bin/sh",
                    "-c",
                    "printf 'noise\\n' >&2; "
                    "printf '\\0offswamp:faketrailer:{\"exitCode\":0}' >&2",
                ]
            )
        )
        self.assertEqual(run.result["exitCode"], 0)
        self.assertTrue(run.stderr.startswith(b"noise"))
        # The fake trailer stays child stderr; the real one was parsed by
        # nonce and stripped.
        self.assertIn(b"faketrailer", run.stderr)
        self.assertNotIn(b"faketrampler", run.stderr)

    def test_result_carries_the_runner_version(self) -> None:
        run = invoke(base_request(argv=["true"]))
        self.assertEqual(run.result["v"], 1)


class Timeout(unittest.TestCase):
    def test_timeout_kills_the_child(self) -> None:
        started = time.monotonic()
        run = invoke(
            base_request(argv=["sleep", "30"], timeoutMs=250)
        )
        elapsed = time.monotonic() - started
        self.assertTrue(run.result["timedOut"])
        self.assertIsNone(run.result["exitCode"])
        self.assertLess(elapsed, 10)


    def test_version_mismatch_fails_without_a_trailer(self) -> None:
        payload = json.dumps(
            {"v": 99, "nonce": "n", "argv": ["true"]}
        ).encode()
        process = subprocess.run(
            [sys.executable, str(RUNNER)],
            input=len(payload).to_bytes(4, "big") + payload,
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(process.returncode, 2)
        self.assertIn(b"protocol version mismatch", process.stderr)
        self.assertNotIn(TRAILER_PREFIX, process.stderr)

    def test_garbage_request_fails_cleanly(self) -> None:
        process = subprocess.run(
            [sys.executable, str(RUNNER)],
            input=b"\x00\x00\x00\x05notjson",
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(process.returncode, 2)
        self.assertIn(b"not valid JSON", process.stderr)

    def test_both_argv_and_script_is_rejected(self) -> None:
        run = invoke(
            base_request(argv=["true"], script="true")
        )
        self.assertIn("exactly one of argv or script", run.result["error"])

    def test_invalid_umask_is_rejected(self) -> None:
        run = invoke(base_request(argv=["true"], umask="999"))
        self.assertIn("octal", run.result["error"])

    def test_bad_nonce_is_rejected_without_a_trailer(self) -> None:
        payload = json.dumps(
            {"v": 1, "nonce": "n:o", "argv": ["true"]}
        ).encode()
        process = subprocess.run(
            [sys.executable, str(RUNNER)],
            input=len(payload).to_bytes(4, "big") + payload,
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(process.returncode, 2)
        self.assertIn(b"nonce", process.stderr)

    def test_empty_argv_is_rejected(self) -> None:
        run = invoke(base_request(argv=[]))
        self.assertIn("argv", run.result["error"])


if __name__ == "__main__":
    unittest.main()
