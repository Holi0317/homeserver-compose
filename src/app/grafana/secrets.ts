import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Podman secrets consumed by the grafana container (lab-27i): the admin
 * login and database passwords are mounted as files and read through the
 * official entrypoint `*__FILE` convention, keeping values out of
 * /proc/PID/environ. The telegram alerting values stay on the
 * {{secret:}} file path instead: grafana's provisioning env expansion
 * re-types purely numeric values, so the chat id cannot ride an env
 * var. Values resolve from 1Password (`op read`) locally inside the
 * PodmanSecret apply step.
 */
export const adminPasswordSecret: PodmanSecretResource = {
  key: "grafana-admin-password",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference: "op://homelab/grafana.admin-password/password",
  },
};

export const dbPasswordSecret: PodmanSecretResource = {
  key: "grafana-db-password",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference: "op://homelab/grafana.db-password/password",
  },
};
