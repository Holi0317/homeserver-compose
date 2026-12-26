import json
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


MODULE = runpy.run_path(str(Path(__file__).with_name('quadlet-network.py')))
OPERATE = MODULE['operate']
PODMAN, SYSTEMCTL = MODULE['PODMAN'], MODULE['SYSTEMCTL']
MARKER = MODULE['MARKER']
NAME = 'private-bridge'
NETWORK_ID = 'a' * 64
CONTAINER = 'b' * 64
POD = 'c' * 64
CREATED = '2026-01-01T00:00:00.000000001Z'
SERVICE = 'ingress-network.service'
COMMAND = f'/usr/bin/podman network create --ignore --driver bridge {NAME}'


class Host(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.quadlets, self.generator, self.vendor = (root / p for p in ('quadlets', 'generator', 'vendor'))
        for path in (self.quadlets, self.generator, self.vendor):
            path.mkdir()
        self.source = self.quadlets / 'ingress.network'
        self.source.write_text(f'[Network]\nNetworkName={NAME}\nDriver=bridge\n')
        info = self.source.stat()
        self.identity = f'{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}'
        self.fragment = self.generator / SERVICE
        self.fragment.write_text(
            f'[Unit]\nSourcePath={self.source}\n'
            f'[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart={COMMAND}\n'
        )
        (self.vendor / 'podman-restart.service').write_text(
            '[Service]\nEnvironment=LOGGING="--log-level=info"\n'
            'ExecStart=/usr/bin/podman $LOGGING start --all --filter restart-policy=always\n'
        )
        self.proof = {'name': NAME, 'id': NETWORK_ID, 'created': CREATED, 'marker': 'd' * 64}
        self.runtime = self.proof.copy()
        self.properties = dict(Id=SERVICE, Names=SERVICE, LoadState='loaded', ActiveState='active',
                               FragmentPath=str(self.fragment), SourcePath=str(self.source),
                               NeedDaemonReload='no', Type='oneshot', RemainAfterExit='yes',
                               RefuseManualStop='no', ExecStart=f'{{ path=/usr/bin/podman ; argv[]={COMMAND} ; pid=0 }}')
        self.containers = []
        self.pods = []
        self.commands = []
        self.writes = []
        self.fail_inspect = False
        self.fail_removal = False
        self.fail_verification = False
        self.racing_create = False
        for mock in (
            patch.dict(OPERATE.__globals__, {'QUADLETS': (self.quadlets,)}),
            patch.dict(MODULE['os'].environ, {}, clear=True),
            patch.object(MODULE['os'], 'geteuid', return_value=0),
            patch.object(subprocess, 'run', side_effect=self.run_command),
        ):
            mock.start()
            self.addCleanup(mock.stop)

    def run_command(self, argv, **_):
        self.commands.append(argv)

        def output(value='', code=0):
            return subprocess.CompletedProcess(argv, code, value if isinstance(value, str) else json.dumps(value))

        if argv[:len(SYSTEMCTL)] == SYSTEMCTL:
            args = argv[len(SYSTEMCTL):]
            if args == ('show-environment',):
                return output()
            if args == ('show', '--property=UnitPath', '--value'):
                return output(f'{self.generator} {self.vendor}\n')
            if args[0] == 'show' and args[-1] == SERVICE:
                keys = args[2].removeprefix('--property=').split(',')
                return output('\n'.join(f'{key}={self.properties.get(key, "")}' for key in keys))
            if args == ('--job-mode=ignore-dependencies', 'stop', '--', SERVICE):
                self.properties['ActiveState'] = 'inactive'
                self.writes.append(argv)
                return output()
        if argv[:len(PODMAN)] == PODMAN:
            args = argv[len(PODMAN):]
            if args == ('info', '--format', 'json'):
                return output({'host': {'networkBackend': 'netavark', 'security': {'rootless': False}}})
            if len(args) == 4 and args[0] == 'network' and args[2] == '--':
                if args[1] == 'rm':
                    self.assertEqual(args[-1], NETWORK_ID)
                    self.writes.append(argv)
                    if self.fail_removal:
                        return output(code=2)
                    self.runtime = None
                    return output(NETWORK_ID)
                present = self.runtime is not None and args[-1] in (self.runtime['name'], self.runtime['id'])
                if args[1] == 'exists':
                    if self.fail_verification and args[-1] == NETWORK_ID and self.runtime is None:
                        return output('potentially sensitive output', code=125)
                    return output(code=0 if present else 1)
                if args[1] == 'inspect' and present:
                    observed = {key: value for key, value in self.runtime.items() if key != 'marker'}
                    observed['labels'] = {MARKER: self.runtime['marker']}
                    return output([observed])
            if args[:2] == ('network', 'create'):
                self.assertNotIn('--ignore', args)
                self.assertEqual(args[2:4], ('--driver', 'bridge'))
                self.assertEqual(args[-2:], ('--', NAME))
                self.writes.append(argv)
                marker = args[args.index('--label') + 1].removeprefix(f'{MARKER}=')
                self.runtime = {**self.proof, 'marker': 'f' * 64 if self.racing_create else marker}
                return output(code=125 if self.racing_create else 0)
            if args in (('container', 'ps', '--quiet', '--no-trunc', '--all'), ('pod', 'ps', '--quiet', '--no-trunc')):
                rows = self.containers if args[0] == 'container' else self.pods
                return output('\n'.join(row['Id'] for row in rows))
            if args[1:3] == ('inspect', '--') and args[0] in ('container', 'pod'):
                if self.fail_inspect:
                    return output('potentially sensitive output', code=125)
                rows = self.containers if args[0] == 'container' else self.pods
                return output([row for row in rows if row['Id'] in args[3:]])
        self.fail(f'unexpected command: {argv}')

    def retire(self):
        return OPERATE('network-retire', self.source, SERVICE, self.fragment, self.identity, self.proof)

    def container(self, state, used=True):
        return {'Id': CONTAINER, 'Name': 'client', 'State': {'Status': state},
                'HostConfig': {'NetworkMode': 'bridge'},
                'NetworkSettings': {'Networks': {NAME: {'NetworkID': NETWORK_ID}}} if used else {}}

    def test_running_and_stopped_containers_refuse_without_mutations(self):
        for state in ('running', 'exited'):
            with self.subTest(state=state):
                self.containers = [self.container(state)]
                with self.assertRaisesRegex(MODULE['Blocked'], 'container client'):
                    self.retire()
                self.assertEqual([], self.writes)
                self.assertEqual(self.proof, self.runtime)

    def test_pod_reference_is_checked_separately_from_container_networks(self):
        self.containers = [self.container('exited', used=False)]
        self.pods = [{'Id': POD, 'Name': 'client-pod', 'State': 'Exited', 'CreateInfra': True,
                      'InfraContainerID': CONTAINER, 'Containers': [{'Id': CONTAINER}],
                      'InfraConfig': {'Networks': [NETWORK_ID[:12]]}}]
        with self.assertRaisesRegex(MODULE['Blocked'], 'pod client-pod'):
            self.retire()
        self.assertEqual([], self.writes)

    def test_failed_inspection_and_unverified_declaration_refuse_before_mutation(self):
        self.containers = [self.container('exited', used=False)]
        self.fail_inspect = True
        with self.assertRaisesRegex(MODULE['Uncertain'], 'inspect Podman containers failed'):
            self.retire()
        self.fail_inspect = False
        (self.quadlets / 'unknown.kube').write_text('[Kube]\nYaml=opaque.yaml\n')
        with self.assertRaisesRegex(MODULE['Blocked'], 'cannot verify Kubernetes'):
            self.retire()
        self.assertEqual([], self.writes)

    def test_installed_references_include_quadlet_dropins_and_inactive_systemd_units(self):
        dropin = self.quadlets / 'client.pod.d'
        dropin.mkdir()
        conf = dropin / '50-network.conf'
        conf.write_text('[Pod]\nNetwork=ingress.network:alias=client\n')
        with self.assertRaisesRegex(MODULE['Blocked'], '50-network.conf'):
            self.retire()
        conf.unlink()
        (self.vendor / 'client.service').write_text(f'[Service]\nExecStart=/usr/bin/podman run --network={NETWORK_ID[:12]} image\n')
        with self.assertRaisesRegex(MODULE['Blocked'], 'client.service'):
            self.retire()
        self.assertEqual([], self.writes)

    def test_changed_runtime_or_stop_hook_refuses_without_mutations(self):
        self.runtime['created'] = '2026-12-25T00:00:00Z'
        with self.assertRaisesRegex(MODULE['Blocked'], 'incarnation changed'):
            self.retire()
        self.runtime = self.proof.copy()
        self.properties['ExecStopPost'] = '{ path=/usr/bin/podman ; argv[]=/usr/bin/podman network rm -f x }'
        with self.assertRaisesRegex(MODULE['Blocked'], 'unsupported behavior'):
            self.retire()
        self.assertEqual([], self.writes)

    def test_removal_failure_or_uncertain_absence_does_not_stop_service(self):
        self.fail_removal = True
        with self.assertRaisesRegex(MODULE['Uncertain'], 'remove exact Podman network failed'):
            self.retire()
        self.fail_removal = False
        self.fail_verification = True
        with self.assertRaisesRegex(MODULE['Uncertain'], 'verify network ID absence failed'):
            self.retire()
        self.assertEqual('active', self.properties['ActiveState'])
        self.assertEqual([(*PODMAN, 'network', 'rm', '--', NETWORK_ID)] * 2, self.writes)
        self.assertTrue(self.source.exists())

    def test_exact_removal_requires_both_absence_checks_before_non_cascading_stop(self):
        self.assertEqual({'outcome': 'removed'}, self.retire())
        remove, stop = self.writes
        self.assertEqual((*PODMAN, 'network', 'rm', '--', NETWORK_ID), remove)
        self.assertEqual((*SYSTEMCTL, '--job-mode=ignore-dependencies', 'stop', '--', SERVICE), stop)
        between = self.commands[self.commands.index(remove) + 1:self.commands.index(stop)]
        self.assertIn((*PODMAN, 'network', 'exists', '--', NAME), between)
        self.assertIn((*PODMAN, 'network', 'exists', '--', NETWORK_ID), between)
        self.assertEqual('inactive', self.properties['ActiveState'])
        self.assertEqual({'outcome': 'alreadyAbsent'}, self.retire())
        self.assertEqual([remove, stop], self.writes)

    def test_prepare_uses_generated_name_and_refuses_adoption_or_create_race(self):
        def prepare():
            return OPERATE('network-prepare', self.source, SERVICE, self.fragment, self.identity)

        with self.assertRaisesRegex(MODULE['Blocked'], 'exists outside this apply'):
            prepare()
        self.assertEqual([], self.writes)
        self.runtime = None
        self.racing_create = True
        with self.assertRaisesRegex(MODULE['Uncertain'], 'create owned Podman network failed'):
            prepare()
        self.racing_create = False
        self.runtime = None
        self.assertEqual({'proof': self.runtime} | prepare(), {'proof': self.runtime})
        self.assertEqual(NAME, self.runtime['name'])
        self.assertNotEqual(self.proof['marker'], self.runtime['marker'])


if __name__ == '__main__':
    unittest.main()
