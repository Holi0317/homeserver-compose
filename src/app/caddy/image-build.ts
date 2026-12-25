import type { FileResource } from "../../resource/file/service.ts";
import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/caddy/image-build.yaml — the .build quadlet
 * plus its build-context file (swamp's copy+install workflow steps become a
 * File instance the kind diffs automatically).
 */
// The build is a oneshot, so the workflow forces a restart instead of
// declaring a continuously running desired state.
export const imageBuild: SystemdUnitResource = {
  key: "caddy-cloudflare-ddns.build",
  spec: {
    ssh: "athena",
    enabled: true,
    preventDestroy: true,
    content: `[Unit]
Description=Build Caddy with Cloudflare DNS and Dynamic DNS modules
Requires=caddy-data-dir.service
After=caddy-data-dir.service
Before=caddy.service

[Build]
ImageTag=localhost/caddy-cloudflare-ddns:2.11.4
File=/srv/persistent/caddy/build/Containerfile
SetWorkingDirectory=/srv/persistent/caddy/build
Pull=missing

[Install]
WantedBy=multi-user.target
`,
  },
};

export const containerfile: FileResource = {
  key: "/srv/persistent/caddy/build/Containerfile",
  spec: {
    ssh: "athena",
    mode: "0644",
    owner: "0",
    group: "0",
    preventDestroy: false,
    sourcePath: "caddy/Containerfile",
  },
};
