import type { FileResource } from "../../resource/file.ts";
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
    content: `FROM docker.io/library/caddy:2.11.4-builder AS builder

RUN xcaddy build v2.11.4 \\
    --with github.com/caddy-dns/cloudflare@a8737d095ad5a48ca031cea6ab704057dbc2d250 \\
    --with github.com/mholt/caddy-dynamicdns@67d107a42c0279f6e6d58a6afe646745c8b44f78

FROM docker.io/library/caddy:2.11.4-alpine

COPY --from=builder /usr/bin/caddy /usr/bin/caddy
`,
  },
};
