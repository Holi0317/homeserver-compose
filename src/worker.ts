import * as restate from "@restatedev/restate-sdk";
import { appCaddy } from "./app/caddy/workflow.ts";
import { appHttpbin } from "./app/httpbin/workflow.ts";
import { caddyConfig } from "./resource/caddy/config.ts";
import { podmanSecret } from "./resource/podman/secret.ts";
import { systemdUnit } from "./resource/systemd/unit.ts";
import { file } from "./resource/file.ts";
import { ssh } from "./resource/ssh.ts";

/**
 * Restate worker endpoint for the lab-vwd.1 spike. One kind object per
 * resource type lives under src/resource/<domain>; per-app instance specs
 * (pure data) live under src/app/<app>.
 */
void restate.serve({
  services: [
    caddyConfig,
    systemdUnit,
    podmanSecret,
    file,
    ssh,
    appCaddy,
    appHttpbin,
  ],
  port: 9080,
});
