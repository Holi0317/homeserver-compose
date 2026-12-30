import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Mapping ports of the four @adam/cfgmgmt/directory bootstrap models: the
 * repo convention (cf. wave 2b) converges a directory with a oneshot
 * `install -d` unit, so the prep is durable and idempotent on the host.
 * These units are new remote state the swamp models did not create.
 */

/** Port of models/bootstrap/coredump-conf-dir.yaml. */
export const coredumpConfDir: SystemdUnitResource = {
  key: "coredump-conf-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare systemd coredump drop-in directory

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/systemd/coredump.conf.d
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};

/** Port of models/bootstrap/journald-conf-dir.yaml. */
export const journaldConfDir: SystemdUnitResource = {
  key: "journald-conf-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare systemd journald drop-in directory

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/systemd/journald.conf.d
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};

/** Port of models/bootstrap/podman-conf-dir.yaml. */
export const podmanConfDir: SystemdUnitResource = {
  key: "podman-conf-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Podman containers.conf drop-in directory

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/containers/containers.conf.d
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};

/** Port of models/bootstrap/podman-registries-dir.yaml. */
export const podmanRegistriesDir: SystemdUnitResource = {
  key: "podman-registries-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Podman registries drop-in directory

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/containers/registries.conf.d
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
