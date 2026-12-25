"""Check the local Podman store and installed unit definitions before removal.

Only safe diagnostics leave the host. Inspect data and unit files can contain
credentials even when they do not reference the secret being removed.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Sequence
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
from traceback import walk_tb
from typing import Any, cast


class DestroyError(Exception):
    pass


def command(stage: str, *argv: str, ok: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, check=False,
        )
    except (OSError, UnicodeError) as error:
        raise DestroyError(f"{stage} failed") from error
    if result.returncode not in ok:
        raise DestroyError(f"{stage} failed (exit {result.returncode})")
    return result


def inspect(stage: str, kind: str, ids: Sequence[str]) -> list[dict[str, Any]]:
    return json.loads(command(stage, "podman", kind, "inspect", "--", *ids).stdout)


def string_list(value: object) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise ValueError
    return cast(list[str], value)


def secret_options(words: Iterable[str]) -> Iterator[str]:
    options = iter(words)
    for word in options:
        if word == "--secret":
            yield next(options, "")
        elif word.startswith("--secret="):
            yield word[len("--secret="):]


class Secret:
    def __init__(self, name: str, identity: str) -> None:
        self.name = name
        self.identity = identity

    def matches(self, reference: str) -> bool:
        # Podman accepts ID prefixes as well as names.
        return reference == self.name or bool(reference and self.identity.startswith(reference))

    def check(self, reference: str, consumer: str) -> None:
        if self.matches(reference):
            raise DestroyError(f"in use by {consumer}; remove or update the consumer first")

    def check_option(
        self, option: str, consumer: str, *, unit: bool = False,
    ) -> tuple[str, dict[str, str]]:
        name, *options = option.split(",")
        if not name or (unit and any(c in name for c in "$%\\")):
            raise DestroyError(f"cannot resolve a secret reference in {consumer}")
        self.check(name, consumer)
        return name, {
            key: value
            for key, equals, value in (field.partition("=") for field in options)
            if equals
        }


def object_ids(kind: str, *options: str) -> list[str]:
    stage = f"list Podman {kind}s"
    ids = command(stage, "podman", kind, "ps", "--quiet", "--no-trunc", *options).stdout.split()
    if any(not re.fullmatch(r"[0-9a-f]{64}", identity) for identity in ids):
        raise DestroyError(f"{stage} returned invalid IDs")
    return ids


def objects(kind: str, ids: Sequence[str]) -> Iterator[dict[str, Any]]:
    # Bound the size of both the inspect result and the child argv.
    for start in range(0, len(ids), 32):
        batch = ids[start:start + 32]
        rows = inspect(f"inspect Podman {kind}s", kind, batch)
        if set(row.get("Id", row.get("ID")) for row in rows) != set(batch):
            raise DestroyError(f"inspect Podman {kind}s returned incomplete results")
        yield from rows


def check_podman(secret: Secret) -> None:
    containers = object_ids("container", "--all")
    container_ids = set(containers)
    infra_commands: dict[str, list[str]] = {}
    pods: dict[str, str] = {}
    for pod in objects("pod", object_ids("pod")):
        consumer = f"pod {pod['Name']}"
        for member in pod.get("Containers") or []:
            if member["Id"] not in container_ids:
                raise DestroyError(f"container inventory changed while checking {consumer}; retry destroy")
            pods[member["Id"]] = consumer
        if pod.get("InfraContainerID"):
            # Podman creates the infra container from the pod command rather
            # than recording a separate container command.
            infra_commands[pod["InfraContainerID"]] = string_list(pod.get("CreateCommand"))

    for container in objects("container", containers):
        identity = container.get("Id", container.get("ID"))
        consumer = f"container {container['Name']}"
        if pod := pods.get(identity):
            consumer += f" ({pod})"
        config = container["Config"]
        for mount in config.get("Secrets") or []:
            secret.check(mount["Name"], consumer)
            secret.check(mount["ID"], consumer)

        env_names = set()
        creation = string_list(config.get("CreateCommand")) or infra_commands.get(identity)
        if not creation:
            raise DestroyError(f"cannot verify environment secret references in {consumer}")
        for option in secret_options(creation):
            name, options = secret.check_option(option, consumer)
            if options.get("type") == "env":
                env_names.update((name, options.get("target", name)))
        # Inspect exposes mounts but not the env-secret map. Depending on
        # Podman version it masks env values using the source or target name.
        # If a mask cannot be attributed to a creation flag, don't guess.
        for assignment in string_list(config.get("Env")):
            name, _, value = assignment.partition("=")
            if value == "*******" and name not in env_names:
                raise DestroyError(f"cannot identify an environment secret in {consumer}")


def unit_settings(path: Path) -> Iterator[tuple[str, str, str]]:
    pending = ""
    section = ""
    with path.open(encoding="utf-8") as stream:
        for physical in stream:
            line = physical.strip()
            if not line or line.startswith(("#", ";")):
                continue
            if line.endswith("\\"):
                pending += line[:-1] + " "
                continue
            key, equals, value = (pending + line).partition("=")
            pending = ""
            if key.startswith("[") and key.endswith("]") and not equals:
                section = key[1:-1]
            elif equals:
                yield section, key.strip(), value.strip()
    if pending:
        raise ValueError


def check_unit(secret: Secret, path: Path, quadlet: bool) -> None:
    mode = path.stat().st_mode
    if not stat.S_ISREG(mode):
        if path.resolve() == Path("/dev/null"):
            return  # systemd mask
        raise ValueError

    consumer = f"unit {path}"
    for section, key, value in unit_settings(path):
        if not value:
            continue
        if quadlet and section == "Container" and key == "Secret":
            if "\\" in value:
                raise DestroyError(f"cannot resolve an escaped secret reference in {consumer}")
            for word in shlex.split(value):
                secret.check_option(word, consumer, unit=True)
        elif (section == "Service" and key.startswith("Exec")) or (
            quadlet and key in {"PodmanArgs", "GlobalArgs"}
        ):
            podman_args = key in {"PodmanArgs", "GlobalArgs"}
            if not podman_args and not re.search(r"\bpodman\b", value):
                continue
            words = shlex.split(value)
            direct = any(Path(word.lstrip("-+!:@|")).name == "podman" for word in words)
            if direct or podman_args:
                if "\\" in value or any(word.startswith("$") for word in words):
                    raise DestroyError(f"cannot resolve dynamic Podman arguments in {consumer}")
                if "kube" in words and "play" in words:
                    raise DestroyError(f"cannot verify a Kubernetes manifest used by {consumer}")
            for option in secret_options(words):
                secret.check_option(option, consumer, unit=True)
            if any(re.search(r"(?:^|\s)--secret(?:\s|=)", word) and
                   any(c.isspace() for c in word) for word in words
                   if not word.startswith("--secret=")):
                raise DestroyError(f"cannot resolve an indirect secret reference in {consumer}")
        elif quadlet and section == "Kube" and key == "Yaml":
            # kube play can look up secrets by name inside an external YAML
            # manifest. Never infer absence from the Quadlet text alone.
            raise DestroyError(f"cannot verify a Kubernetes manifest used by {consumer}")


QUADLET_SUFFIXES = {".artifact", ".build", ".container", ".image", ".kube", ".network", ".pod", ".volume"}


def unit_paths(directory: Path, quadlet: bool, visited: set[Path]) -> Iterator[Path]:
    try:
        resolved = directory.resolve(strict=True)
    except FileNotFoundError:
        if directory.is_symlink():
            raise
        return  # Optional search directory is not installed.
    if resolved in visited:
        return
    visited.add(resolved)
    for path in directory.iterdir():
        if quadlet and directory.name == "users" and path.name.isdecimal() and path.name != str(os.geteuid()):
            continue
        if path.name.endswith(".d"):
            for dropin in path.iterdir():
                if dropin.suffix == ".conf":
                    yield dropin
        elif path.suffix in (QUADLET_SUFFIXES if quadlet else {".service"}):
            yield path
        elif quadlet and path.name != "users" and stat.S_ISDIR(path.stat().st_mode):
            yield from unit_paths(path, quadlet, visited)


def check_units(secret: Secret) -> None:
    root = os.geteuid() == 0
    systemd = command("list systemd unit paths", "systemd-analyze", "--system" if root else "--user",
                      "unit-paths").stdout.splitlines()
    if not systemd or not all(Path(path).is_absolute() for path in systemd):
        raise DestroyError("invalid systemd unit search paths")
    if override := os.environ.get("QUADLET_UNIT_DIRS"):
        quadlet = override.split(":")
    elif root:
        quadlet = ["/run/containers/systemd", "/etc/containers/systemd", "/usr/share/containers/systemd"]
    else:
        uid = os.geteuid()
        runtime = os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{uid}")
        config = os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))
        quadlet = [f"{runtime}/containers/systemd", f"{config}/containers/systemd",
                   "/etc/containers/systemd/users", f"/etc/containers/systemd/users/{uid}",
                   "/usr/share/containers/systemd/users", f"/usr/share/containers/systemd/users/{uid}"]
    for paths, source in ((quadlet, True), (systemd, False)):
        visited: set[Path] = set()
        for directory in map(Path, paths):
            for path in unit_paths(directory, source, visited):
                try:
                    check_unit(secret, path, source)
                except (OSError, ValueError) as error:
                    raise DestroyError(f"cannot inspect unit {path}") from error


def destroy(name: str) -> None:
    def exists(stage: str) -> bool:
        return command(stage, "podman", "secret", "exists", "--", name, ok=(0, 1)).returncode == 0

    if not exists("check secret existence"):
        return
    try:
        row, = inspect("inspect secret identity", "secret", [name])
        identity = row["ID"]
        if row["Spec"]["Name"] != name or not isinstance(identity, str) or not identity:
            raise ValueError
    except (TypeError, ValueError, KeyError) as error:
        raise DestroyError("cannot confirm the exact secret identity") from error

    try:
        secret = Secret(name, identity)
        check_podman(secret)
        check_units(secret)
    except (OSError, TypeError, ValueError, KeyError, AttributeError) as error:
        raise DestroyError("cannot complete the Podman or unit usage check") from error

    command("remove secret", "podman", "secret", "rm", "--ignore", "--", identity)
    if exists("verify secret absence"):
        raise DestroyError("secret still exists after removal")


def report_failure(error: Exception) -> None:
    detail: BaseException | None = error
    if isinstance(error, DestroyError):
        print(error, file=sys.stderr)
        detail = error.__cause__
    else:
        print("could not complete secret destroy", file=sys.stderr)

    # SSH journals stderr. Keep the exception type and stack locations, not
    # exception messages, source lines, or locals that could expose credentials.
    while detail is not None:
        print(f"{type(detail).__name__} traceback (most recent call last):", file=sys.stderr)
        if detail.__traceback__ is not None:
            for frame, line in walk_tb(detail.__traceback__):
                code = frame.f_code
                print(f"  {code.co_filename}:{line} in {code.co_name}", file=sys.stderr)
        detail = detail.__cause__


if __name__ == "__main__":
    try:
        destroy(os.environ["PODMAN_SECRET_NAME"])
    except Exception as error:
        report_failure(error)
        sys.exit(1)
