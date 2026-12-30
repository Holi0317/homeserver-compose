import type { FileResource } from "../../resource/file/service.ts";

/**
 * Instance ports of the five @adam/cfgmgmt/file bootstrap models. Content,
 * ownership, and mode match the live swamp renders (root:root 0644).
 */

/** Port of models/bootstrap/apt-autoclean.yaml. */
export const aptAutoclean: FileResource = {
  key: "/etc/apt/apt.conf.d/99-autoclean",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `APT::Periodic::AutocleanInterval "7";\n`,
  },
};

/** Port of models/bootstrap/journald-size.yaml. */
export const journaldSize: FileResource = {
  key: "/etc/systemd/journald.conf.d/99-size-limit.conf",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `[Journal]
SystemMaxUse=512M
RuntimeMaxUse=64M
`,
  },
};

/** Port of models/bootstrap/coredump-limit.yaml. */
export const coredumpLimit: FileResource = {
  key: "/etc/systemd/coredump.conf.d/99-limit.conf",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `[Coredump]
Storage=external
MaxUse=1G
`,
  },
};

/** Port of models/bootstrap/podman-journald-logging.yaml. */
export const podmanJournaldLogging: FileResource = {
  key: "/etc/containers/containers.conf.d/99-journald-logging.conf",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `# Route container stdout/stderr into journald so the Vector log shipper
# can forward service logs to VictoriaLogs.
[engine]
log_driver="journald"
`,
  },
};

/** Port of models/bootstrap/podman-registries.yaml. */
export const podmanRegistries: FileResource = {
  key: "/etc/containers/registries.conf.d/99-mirror-gcr.conf",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `[[registry]]
prefix = "docker.io"
location = "docker.io"

[[registry.mirror]]
location = "mirror.gcr.io"
`,
  },
};
