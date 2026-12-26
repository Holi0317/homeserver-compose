"""Verify and retire a rootful Quadlet network without exporting inspect data."""

import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import subprocess


QUADLETS = tuple(Path(p) for p in (
    '/run/containers/systemd', '/etc/containers/systemd', '/usr/share/containers/systemd',
))
QUADLET_SUFFIXES = {'.container', '.pod', '.network', '.kube', '.build', '.image', '.volume', '.artifact'}
UNIT_SUFFIXES = {'.service', '.target', '.timer', '.socket', '.path', '.mount', '.automount', '.slice', '.swap', '.device', '.scope'}
DEPENDENCIES = ('.wants', '.requires', '.upholds')
PODMAN = ('/usr/bin/podman', '--remote=false')
SYSTEMCTL = ('systemctl', '--system', '--no-pager')
MARKER = 'io.lab.workflow.network-incarnation'
UNIT_REFERENCES = {'After', 'Before', 'BindsTo', 'Conflicts', 'OnFailure', 'OnSuccess',
                   'PartOf', 'PropagatesReloadTo', 'PropagatesStopTo', 'ReloadPropagatedFrom',
                   'Requires', 'Requisite', 'StopPropagatedFrom', 'Upholds', 'Wants',
                   'Alias', 'Also', 'RequiredBy', 'WantedBy', 'UpheldBy', 'Unit', 'Service'}
STOCK_LOGGING_UNITS = {'podman.service', 'podman-restart.service'}
NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*\Z')
IDENTITY = re.compile(r'[a-f0-9]{64}\Z')
CREATED = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)\Z')


class Blocked(Exception):
    pass


class Uncertain(Exception):
    pass


def run(stage, *argv, ok=(0,)):
    result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            text=True, encoding='utf-8', check=False)
    if result.returncode not in ok:
        raise Uncertain(f'{stage} failed (exit {result.returncode})')
    return result


def describe(path):
    # Paths are diagnostic identifiers, never file contents or arbitrary argv.
    return re.sub(r'[^a-zA-Z0-9/_.@:\\-]', '?', str(path))[:240]


def settings(path):
    stage = f'cannot verify installed declaration {describe(path)}'
    try:
        if path.resolve(strict=True) == Path('/dev/null'):
            return
        if not stat.S_ISREG(path.stat().st_mode):
            raise ValueError
        pending = ''
        section = ''
        with path.open(encoding='utf-8') as stream:
            for physical in stream:
                line = physical.strip()
                if not line or line.startswith(('#', ';')):
                    continue
                if line.endswith('\\'):
                    pending += line[:-1] + ' '
                    continue
                line = pending + line
                pending = ''
                key, equals, value = line.partition('=')
                if not equals and line.startswith('[') and line.endswith(']'):
                    section = line[1:-1]
                elif section and equals and key.strip():
                    yield section, key.strip(), value.strip()
                else:
                    raise ValueError
        if pending:
            raise ValueError
    except (OSError, ValueError, RuntimeError) as error:
        raise Uncertain(stage) from error


def require_local_store():
    # SystemdUnit manages the system manager, not a user manager or remote
    # Podman socket. A store/config override cannot be compared to the unit.
    if os.geteuid() != 0:
        raise Blocked('Quadlet network retirement requires the rootful Podman store')
    manager = run('read systemd environment', *SYSTEMCTL, 'show-environment').stdout
    prefixes = ('CONTAINERS_', 'STORAGE_')
    overrides = {'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'QUADLET_UNIT_DIRS',
                 'PODMAN_CONNECTIONS_CONF', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR'}
    keys = {*os.environ, *(line.partition('=')[0] for line in manager.splitlines())}
    if keys & overrides or any(key.startswith(prefixes) for key in keys):
        raise Blocked('cannot verify the Podman store or Quadlet search paths with environment overrides')
    info = json.loads(run('inspect Podman store', *PODMAN, 'info', '--format', 'json').stdout)
    host = info['host']
    if host['networkBackend'] != 'netavark' or host['security']['rootless'] is not False:
        raise Blocked('network retirement supports only local rootful Netavark')


def manager_show(service):
    keys = ('Id', 'Names', 'LoadState', 'ActiveState', 'FragmentPath', 'SourcePath',
            'DropInPaths', 'NeedDaemonReload', 'Type', 'RemainAfterExit', 'ExecStart',
            'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'ExecCondition',
            'RefuseManualStop', 'PropagatesStopTo', 'BoundBy', 'ConsistsOf', 'RequiredBy',
            'RequisiteOf', 'TriggeredBy', 'OnFailure', 'OnSuccess', 'UpheldBy')
    result = run('inspect systemd network service', *SYSTEMCTL, 'show', '--all',
                 f'--property={",".join(keys)}', '--', service, ok=(0, 1, 4))
    props = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    if (props.get('LoadState') == 'not-found' and props.get('ActiveState') == 'inactive'
            and props.get('FragmentPath') == ''):
        return None
    if result.returncode or any(key not in props for key in keys):
        raise Uncertain('cannot verify the loaded Quadlet network service')
    return props


def source_matches(path, identity):
    try:
        meta = path.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or path.resolve() != path
            or f'{meta.st_dev}:{meta.st_ino}:{meta.st_ctime_ns}' != identity):
        raise Blocked('Quadlet network source incarnation changed')
    return True


def creation_command(source, service, fragment, source_identity):
    source_present = source_matches(source, source_identity)
    props = manager_show(service)
    if props is None:
        try:
            fragment.lstat()
        except FileNotFoundError:
            if not source_present:
                return None, 'inactive'
        raise Blocked('the Quadlet source has no verified generator binding')
    if (props['Id'] != service or props['Names'] != service or props['LoadState'] != 'loaded'
            or props['FragmentPath'] != str(fragment) or props['SourcePath'] != str(source)
            or props['ActiveState'] not in ('active', 'inactive') or props['DropInPaths']
            or (props['NeedDaemonReload'] != 'no' and (source_present or props['ActiveState'] != 'inactive'))
            or props['Type'] != 'oneshot' or props['RemainAfterExit'] != 'yes'
            or props['RefuseManualStop'] != 'no'
            or any(props[key] for key in ('ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost',
                                          'ExecCondition', 'PropagatesStopTo', 'BoundBy', 'ConsistsOf',
                                          'RequiredBy', 'RequisiteOf', 'TriggeredBy', 'OnFailure',
                                          'OnSuccess', 'UpheldBy'))):
        raise Blocked('the loaded Quadlet network service is foreign or has unsupported behavior')
    if fragment.resolve(strict=True) != fragment:
        raise Blocked('the generated Quadlet network service is not canonical')
    cmd = None
    for section, key, value in settings(fragment):
        if section == 'Service':
            if key == 'ExecStart' and cmd is None and not any(c in value for c in '\\$%'):
                cmd = shlex.split(value)
            elif key not in {'Type', 'RemainAfterExit', 'SyslogIdentifier'}:
                raise Blocked('the generated Quadlet network service has unsupported settings')
        if section == 'Install' and key != 'WantedBy':
            raise Blocked('the Quadlet network has unsupported enablement settings')
        if section == 'X-Network' and key in {'PodmanArgs', 'GlobalArgs', 'ContainersConfModule'}:
            raise Blocked('the Quadlet network uses opaque Podman arguments')
    if not cmd or cmd[:4] != [PODMAN[0], 'network', 'create', '--ignore'] or len(cmd) < 5:
        raise Blocked('cannot verify the generator network creation command')
    # A conservative slice of Quadlet's static bridge create arguments; reject
    # custom drivers, alternate stores and expansion in the generated command.
    name = cmd[-1]
    if not NAME.fullmatch(name) or name == 'podman':
        raise Blocked('the Quadlet network runtime name is unsupported')
    args = iter(cmd[4:-1])
    for option in args:
        if option in {'--disable-dns', '--internal', '--ipv6'}:
            continue
        if option not in {'--driver', '--subnet', '--gateway', '--ip-range', '--dns', '--label', '--opt'}:
            raise Blocked('the Quadlet network uses unsupported create options')
        value = next(args, '')
        if (not value or value.startswith('-') or not re.fullmatch(r'[a-zA-Z0-9_.:/=,+-]+', value)
                or (option == '--driver' and value != 'bridge')
                or (option == '--label' and value.partition('=')[0] == MARKER)
                or (option == '--opt' and value.partition('=')[0] not in {'mtu', 'metric', 'no_default_route', 'isolate'})):
            raise Blocked('the Quadlet network uses an unsupported create argument')
    # systemctl serializes this argv with spaces. The accepted argument subset
    # needs no escaping, so compare the actual loaded argv to the file verbatim.
    loaded_argv = re.fullmatch(r'\{ path=/usr/bin/podman ; argv\[\]=([^;]+) ; .* \}', props['ExecStart'])
    if not loaded_argv or loaded_argv[1] != ' '.join(cmd):
        raise Blocked('the loaded and on-disk network commands differ')
    return cmd, props['ActiveState']


def network(ref, stage):
    # Podman exists distinguishes authoritative absence (1) from probe errors.
    result = run(stage, *PODMAN, 'network', 'exists', '--', ref, ok=(0, 1))
    if result.returncode == 1:
        return None
    row, = json.loads(run(stage, *PODMAN, 'network', 'inspect', '--', ref).stdout)
    name, identity, created = row['name'], row['id'], row['created']
    if (ref not in (name, identity) or not NAME.fullmatch(name) or not IDENTITY.fullmatch(identity)
            or not CREATED.fullmatch(created) or created.startswith('0001-')):
        raise Uncertain(f'{stage} did not identify an exact network')
    marker = (row.get('labels') or {}).get(MARKER)
    return {'name': name, 'id': identity, 'created': created,
            'marker': marker if isinstance(marker, str) and IDENTITY.fullmatch(marker) else None}


def verify_absent(proof):
    by_name = network(proof['name'], 'verify network name absence')
    by_id = network(proof['id'], 'verify network ID absence')
    if by_name is not None or by_id is not None:
        raise Uncertain('could not verify Quadlet network absence by both name and ID')


def check_proof(proof):
    by_name = network(proof['name'], 'inspect bound network name')
    by_id = network(proof['id'], 'inspect bound network ID')
    if by_name != by_id or (by_name is not None and by_name != proof):
        raise Blocked('Podman network incarnation changed')
    return by_name is not None


def references(value, proof):
    ref = value.split(':', 1)[0]
    return ref == proof['name'] or bool(ref and proof['id'].startswith(ref))


def object_ids(kind):
    stage = f'list Podman {kind}s'
    options = ('--all',) if kind == 'container' else ()
    ids = run(stage, *PODMAN, kind, 'ps', '--quiet', '--no-trunc', *options).stdout.split()
    if len(ids) != len(set(ids)) or any(not IDENTITY.fullmatch(identity) for identity in ids):
        raise Uncertain(f'{stage} returned invalid IDs')
    return set(ids)


def inspect_objects(kind, identities):
    stage = f'inspect Podman {kind}s'
    ids = sorted(identities)
    for start in range(0, len(ids), 32):
        batch = ids[start:start + 32]
        rows = json.loads(run(stage, *PODMAN, kind, 'inspect', '--', *batch).stdout)
        if sorted(row['Id'] for row in rows) != batch:
            raise Uncertain(f'{stage} returned incomplete results')
        yield from rows


def check_live(proof):
    containers = object_ids('container')
    pods = object_ids('pod')
    for pod in inspect_objects('pod', pods):
        if pod['CreateInfra'] is True:
            if (pod['InfraContainerID'] not in containers
                    or not all(member['Id'] in containers for member in (pod.get('Containers') or []))):
                raise Uncertain('Podman pod membership changed during inspection')
            networks = pod['InfraConfig']['Networks']
            if networks is not None and not isinstance(networks, list):
                raise Uncertain('cannot verify Podman pod network data')
            if any(references(ref, proof) for ref in networks or []):
                raise Blocked(f"network is in use by Podman pod {describe(pod['Name'])}")
        elif pod['CreateInfra'] is not False:
            raise Uncertain('cannot verify the Podman pod network namespace')
    for container in inspect_objects('container', containers):
        settings = container['NetworkSettings']
        mode = container['HostConfig']['NetworkMode']
        networks = settings.get('Networks', {})
        if not isinstance(networks, dict) or not isinstance(mode, str) or not mode:
            raise Uncertain('cannot verify Podman container network data')
        if (references(mode, proof) or any(references(ref, proof) or (
                    data.get('NetworkID') and references(data['NetworkID'], proof)
                ) for ref, data in networks.items())):
            raise Blocked(f"network is in use by Podman container {describe(container['Name'])}")
    if containers != object_ids('container') or pods != object_ids('pod'):
        raise Uncertain('Podman container or pod inventory changed during inspection')


def directories(path):
    try:
        return list(path.iterdir())
    except FileNotFoundError:
        if path.is_symlink():
            raise
        return []


def declarations(root, *, quadlet, visited, trail=frozenset()):
    canonical = root.resolve()
    if canonical in trail:
        raise Uncertain('a Quadlet search directory has a symlink loop')
    if canonical in visited:
        return
    visited.add(canonical)
    for path in directories(root):
        if quadlet and path.name == 'users':
            continue  # Rootless units use a separate Podman store.
        if path.name.endswith('.d'):
            for item in directories(path):
                if item.suffix == '.conf':
                    yield item
        elif path.suffix in (QUADLET_SUFFIXES if quadlet else UNIT_SUFFIXES):
            yield path
        elif not quadlet and path.name.endswith(DEPENDENCIES):
            yield from directories(path)
        elif quadlet and path.is_dir():
            yield from declarations(path, quadlet=True, visited=visited, trail=trail | {canonical})
        elif quadlet and path.is_symlink():
            path.stat()  # A broken link could represent an unverified search directory.


def check_links(links):
    for link in links:
        path = Path(link['path'])
        meta = path.lstat()
        if (path.parent.resolve(strict=True) != path.parent or not stat.S_ISLNK(meta.st_mode)
                or f'{meta.st_dev}:{meta.st_ino}:{meta.st_ctime_ns}' != link['identity']
                or os.path.normpath(path.parent / path.readlink()) != link['target']):
            raise Blocked('Quadlet network enablement changed during inspection')


def check_declarations(source, service, fragment, proof, links):
    manager_paths = run('read systemd unit search paths', *SYSTEMCTL, 'show',
                        '--property=UnitPath', '--value').stdout.split()
    if not manager_paths or not all(Path(path).is_absolute() for path in manager_paths):
        raise Uncertain('invalid systemd unit search paths')
    known_links = {link['path'] for link in links}
    network_dropins = {'network.d', f'{source.name}.d', *(
        f'{source.name[:index + 1]}.network.d' for index, char in enumerate(source.stem) if char == '-'
    )}
    for roots, quadlet in ((QUADLETS, True), (map(Path, manager_paths), False)):
        visited = set()
        for directory in roots:
            for path in declarations(directory, quadlet=quadlet, visited=visited):
                if path == source or path == fragment or str(path) in known_links:
                    continue
                consumer = f'installed declaration {describe(path)}'
                if quadlet and path.parent.name in network_dropins:
                    raise Blocked(f'cannot verify an external Quadlet network drop-in in {consumer}')
                if path.parent.name.endswith(DEPENDENCIES):
                    if path.name == service or path.resolve() == fragment:
                        # The generator's own WantedBy link disappears with the source.
                        if (path.parent.parent == fragment.parent and path.parent.name.endswith('.target.wants')
                                and path.resolve() == fragment):
                            continue
                        raise Blocked(f'network is referenced by {consumer}')
                    continue
                resolved = path.resolve(strict=True)
                if resolved == Path('/dev/null'):
                    if path.name in {source.name, service}:
                        raise Blocked(f'network is shadowed by {consumer}')
                    continue
                if (path.name in {source.name, service} or resolved in {source, fragment}):
                    raise Blocked(f'network is aliased or shadowed by {consumer}')
                if quadlet and (path.suffix == '.kube' or path.parent.name.endswith('.kube.d')):
                    raise Blocked(f'cannot verify Kubernetes network declarations in {consumer}')
                if quadlet and path.suffix in QUADLET_SUFFIXES:
                    stem = path.stem
                    suffix = '' if path.suffix in {'.container', '.image'} else f'-{path.suffix[1:]}'
                    if (f"{stem.replace('.', '-')}{suffix}.service" == service
                            or path.suffix == '.network' and ('@' in stem or f'systemd-{stem}' == proof['name'])):
                        raise Blocked(f'cannot rule out a second network declaration in {consumer}')
                unit = list(settings(path))
                stock_logging = (
                    not quadlet and path.name in STOCK_LOGGING_UNITS
                    and [value for section, key, value in unit
                         if section == 'Service' and key == 'Environment'] == ['LOGGING="--log-level=info"']
                )
                for section, key, value in unit:
                    if not value:
                        continue
                    if section == 'Service' and (
                        path.name in STOCK_LOGGING_UNITS
                        or path.parent.name in {'service.d', 'podman-.service.d',
                                                'podman.service.d', 'podman-restart.service.d'}
                    ) and (key in {'EnvironmentFile', 'PassEnvironment', 'UnsetEnvironment'}
                           or (key == 'Environment' and not stock_logging)):
                        raise Blocked(f'cannot verify Podman service environment in {consumer}')
                    if quadlet and key in {'PodmanArgs', 'GlobalArgs', 'ContainersConfModule', 'Yaml'}:
                        raise Blocked(f'cannot verify opaque Podman arguments in {consumer}')
                    if key in {'Network', 'NetworkName', 'ServiceName'} and quadlet:
                        if '\\' in value:
                            raise Blocked(f'cannot resolve an escaped network reference in {consumer}')
                        for word in shlex.split(value):
                            if any(c in word for c in '$%\\'):
                                raise Blocked(f'cannot resolve a network reference in {consumer}')
                            if (references(word, proof) or word.split(':', 1)[0] == source.name
                                    or word in {service, service.removesuffix('.service')}):
                                raise Blocked(f'network is referenced by {consumer}')
                    if key in UNIT_REFERENCES and section in {'Unit', 'Install', 'Timer', 'Socket', 'Path'}:
                        if '\\' in value:
                            raise Blocked(f'cannot verify an escaped unit dependency in {consumer}')
                        if any(word in {service, source.name} for word in shlex.split(value)):
                            raise Blocked(f'network is referenced by {consumer}')
                    if section == 'Service' and key.startswith('Exec'):
                        check_exec(value, consumer, source, service, proof, stock_logging)


def check_exec(value, consumer, source, service, proof, stock_logging):
    if not re.search(r'\b(?:podman|docker|nerdctl)\b', value, re.IGNORECASE):
        return
    words = shlex.split(value)
    if not words or Path(words[0].lstrip('-+!:@')).name != 'podman':
        raise Blocked(f'cannot verify an indirect Podman declaration in {consumer}')
    if stock_logging and words[:2] == [PODMAN[0], '$LOGGING'] and words[2:] in (
        ['system', 'service'],
        ['start', '--all', '--filter', 'restart-policy=always'],
        ['stop', '--all', '--filter', 'restart-policy=always'],
    ):
        return
    if '\\' in value or any(word.startswith(('$', '%', '-$')) for word in words):
        raise Blocked(f'cannot resolve dynamic Podman arguments in {consumer}')
    if len(words) < 2 or words[1] in {'kube', 'play', 'compose', 'system', 'runlabel'}:
        # The Podman API service doesn't declare a container or a network.
        if words[1:3] == ['system', 'service']:
            return
        raise Blocked(f'cannot verify opaque Podman network declarations in {consumer}')
    args = iter(words[1:])
    for word in args:
        if word in {'--network', '--net'}:
            ref = next(args, '')
        elif word.startswith(('--network=', '--net=')):
            ref = word.partition('=')[2]
        else:
            if (word in {proof['name'], service, source.name}
                    or (words[1:3] == ['network', 'connect'] and references(word, proof))):
                raise Blocked(f'network is referenced by {consumer}')
            continue
        if not ref or any(c in ref for c in '$%\\'):
            raise Blocked(f'cannot resolve a network reference in {consumer}')
        if references(ref, proof) or ref.split(':', 1)[0] == source.name:
            raise Blocked(f'network is referenced by {consumer}')


def operate(action, source, service, fragment, identity=None, proof=None, links=()):
    require_local_store()
    if action == 'network-absent':
        verify_absent(proof)
        return {'ok': True}
    cmd, active = creation_command(source, service, fragment, identity)
    if cmd is None and action != 'network-retire':
        raise Blocked('cannot confirm the Quadlet network generator binding')
    if proof and cmd and cmd[-1] != proof['name']:
        raise Blocked('the Quadlet generator selects a different Podman network')
    if action == 'network-check':
        if not check_proof(proof):
            raise Blocked('the bound Podman network is absent; retire it before recreating it')
        return {'ok': True}
    if action == 'network-inspect':
        return {'proof': network(cmd[-1], 'inspect the Quadlet network')}
    if action == 'network-prepare':
        if network(cmd[-1], 'check for an existing Quadlet network') is not None:
            raise Blocked('the Quadlet runtime network already exists outside this apply')
        marker = secrets.token_hex(32)
        # --ignore reports success for an external winner of a creation race.
        # Create with the generator's validated argv, omit --ignore, and prove
        # the same invocation's unique label before binding the runtime ID.
        run('create owned Podman network', *PODMAN, 'network', 'create', *cmd[4:-1],
            '--label', f'{MARKER}={marker}', '--', cmd[-1])
        created = network(cmd[-1], 'verify created Podman network')
        if created is None or created['marker'] != marker or not check_proof(created):
            raise Uncertain('cannot verify that this apply created the Quadlet network')
        return {'proof': created}
    if action != 'network-retire':
        raise ValueError
    present = check_proof(proof)
    check_links(links)
    check_declarations(source, service, fragment, proof, links)
    check_live(proof)
    if check_proof(proof) != present:
        raise Uncertain('the Podman network changed during its preflight checks')
    if present:
        # No --force, no disconnect, no name lookup that can delete a successor.
        run('remove exact Podman network', *PODMAN, 'network', 'rm', '--', proof['id'])
    verify_absent(proof)
    # Recheck the current systemd binding in this same SSH step before stopping
    # it, not in a separate step that might replay after a new unit took over.
    checked_cmd, checked_active = creation_command(source, service, fragment, identity)
    if (checked_cmd, checked_active) != (cmd, active):
        raise Uncertain('the Quadlet service changed during network removal')
    if active == 'active':
        run('stop Quadlet network service', *SYSTEMCTL, '--job-mode=ignore-dependencies',
            'stop', '--', service)
        if creation_command(source, service, fragment, identity) != (cmd, 'inactive'):
            raise Uncertain('could not verify that the Quadlet network service stopped')
    return {'outcome': 'removed' if present else 'alreadyAbsent'}


def main():
    request = json.loads(os.environ['NETWORK_REQUEST'])
    try:
        result = operate(os.environ['ACTION'], Path(request['source']), request['service'],
                         Path(request['fragment']), request.get('identity'), request.get('proof'),
                         request.get('links', ()))
    except Blocked as error:
        result = {'blocked': str(error)}
    except Uncertain as error:
        result = {'error': str(error)}
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError):
        result = {'error': 'could not complete Quadlet network inspection or mutation'}
    print(json.dumps(result))


if __name__ == '__main__':
    main()
