import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as yaml from "yaml";
import * as z from "zod";
import { SshProfileSchema, type SshProfile } from "./transport.ts";

/**
 * Registry of the configured SSH connection profiles.
 *
 * The profiles are deployment configuration, not code: they live in
 * `config/ssh.yaml` and are validated when they are loaded. The `Ssh` model
 * owns the registry; resource models reference a profile by name.
 */

/** One named connection profile in the configuration file. */
const SshProfileEntrySchema = SshProfileSchema.extend({
  name: z.string().min(1),
});

/** Shape of the SSH configuration file. */
export const SshConfigSchema = z.strictObject({
  /** Profile used by models that do not name one. */
  defaultProfile: z.string().min(1),
  profiles: z.array(SshProfileEntrySchema).min(1),
});

export type SshConfig = z.infer<typeof SshConfigSchema>;

/** Configuration as written by a caller: the profile fields may be omitted. */
export type SshConfigInput = z.input<typeof SshConfigSchema>;

/** Lookup of the configured connection profiles. */
export interface SshProfileRegistry {
  /** Name of the profile used when a model does not name one. */
  defaultName(): string;
  /** Resolve a profile by name, or the default profile when the name is absent. */
  resolve(name?: string): SshProfile;
  /** Names of the configured profiles. */
  names(): string[];
}

/** Path of the configuration file shipped with the repository. */
export const DEFAULT_SSH_CONFIG_PATH = fileURLToPath(
  new URL("../../../config/ssh.yaml", import.meta.url),
);

/** Build a registry from a configuration; the profiles are validated here. */
export function createSshProfileRegistry(
  config: SshConfigInput,
): SshProfileRegistry {
  const parsed = SshConfigSchema.parse(config);
  const profiles: Record<string, SshProfile> = {};
  for (const entry of parsed.profiles) {
    if (profiles[entry.name] !== undefined) {
      throw new Error(`duplicate SSH profile: ${entry.name}`);
    }
    profiles[entry.name] = {
      host: entry.host,
      port: entry.port,
      user: entry.user,
      hostKeyFingerprint: entry.hostKeyFingerprint,
      connectTimeoutSec: entry.connectTimeoutSec,
      sudo: entry.sudo,
    };
  }
  if (profiles[parsed.defaultProfile] === undefined) {
    throw new Error(
      `default SSH profile '${parsed.defaultProfile}' is not configured`,
    );
  }
  return {
    defaultName: () => parsed.defaultProfile,
    names: () => Object.keys(profiles),
    resolve: (name) => {
      const key = name ?? parsed.defaultProfile;
      const profile = profiles[key];
      if (profile === undefined) {
        throw new Error(
          `unknown SSH profile '${key}'; configured profiles: ${Object.keys(profiles).join(", ")}`,
        );
      }
      return profile;
    },
  };
}

/** Read and validate the configuration file. */
export function loadSshConfig(
  path: string = DEFAULT_SSH_CONFIG_PATH,
): SshConfig {
  const raw = readFileSync(path, "utf8");
  const parsed = SshConfigSchema.safeParse(yaml.parse(raw));
  if (!parsed.success) {
    throw new Error(
      `invalid SSH configuration at ${path}: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

/** Load the configuration file and build its registry. */
export function loadSshProfileRegistry(
  path: string = DEFAULT_SSH_CONFIG_PATH,
): SshProfileRegistry {
  return createSshProfileRegistry(loadSshConfig(path));
}

/**
 * A registry that loads its configuration on first use.
 *
 * The worker starts without reading the configuration; the first remote
 * command loads it. A missing or invalid file then fails that command with a
 * clear error instead of crashing the worker at boot.
 */
export function createLazySshProfileRegistry(
  path?: string,
): SshProfileRegistry {
  let loaded: SshProfileRegistry | undefined;
  const load = (): SshProfileRegistry => {
    loaded ??= loadSshProfileRegistry(
      path ?? process.env.LAB_SSH_CONFIG ?? DEFAULT_SSH_CONFIG_PATH,
    );
    return loaded;
  };
  return {
    defaultName: () => load().defaultName(),
    names: () => load().names(),
    resolve: (name) => load().resolve(name),
  };
}

/**
 * The registry of this deployment.
 *
 * `LAB_SSH_CONFIG` points it at another configuration file.
 */
export const sshProfileRegistry: SshProfileRegistry =
  createLazySshProfileRegistry();
