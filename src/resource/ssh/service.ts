import * as restate from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../runtime/model.ts";
import {
  SecretRefSchema,
  secretStore,
  type SecretStore,
} from "../../secrets/store.ts";
import { resolveSecretTemplate } from "../../template/render.ts";
import {
  assertOk,
  nodeSshTransport,
  SshProfileSchema,
  type ShellSpec,
  type SshProfile,
  type SshRunOptions,
  type SshTransport,
} from "./transport.ts";
import { sshProfileRegistry, type SshProfileRegistry } from "./profiles.ts";

/**
 * SSH transport model.
 *
 * The model owns the connection profiles and the remote operations. Resource
 * models do not talk to an SSH client: they name a profile and call this
 * model, so every remote command is a durable, attributed invocation.
 *
 * The object key is the profile name and the spec names the profile as well:
 * the spec is what the model resolves, the key is the readable address of the
 * invocation (`Ssh/athena/exec`).
 *
 * The remote methods are shared handlers. They run concurrently for the same
 * profile, like the connection pool they use, and they never write object
 * state. `refresh` and `apply` own the key while they run.
 */

/** Spec of the model: the name of the configured connection profile. */
export const SshSpecSchema = z.strictObject({
  /** Name of the configured connection profile. */
  profile: z.string().min(1),
});

export type SshSpec = z.input<typeof SshSpecSchema>;

/** Shell environment of the remote command. */
export const SshShellSpecSchema = z.strictObject({
  /** Environment variables set for the command, in the child process. */
  env: z.record(z.string(), z.string()).optional(),
  /** Working directory for the command. */
  cwd: z.string().min(1).optional(),
  /** Octal process mask, e.g. `027`. */
  umask: z
    .string()
    .regex(/^[0-7]{1,4}$/)
    .optional(),
  /** Interpreter of a script command: a preset name (`bash` — the default,
   * `sh`, `python`) or an argv template with a `{0}` word. */
  shell: z.union([z.string().min(1), z.array(z.string()).min(1)]).optional(),
});

/** Exit codes a command may return without failing the invocation. */
export const SshExitCodesSchema = z.union([
  z.array(z.number().int()),
  z.literal("any"),
]);

/** Arguments of `exec`. */
const SshCommandArgsSchema = z.strictObject({
  /** Command argv, or an explicit trusted shell script. */
  command: z.union([
    z
      .array(z.string())
      .min(1)
      .refine((argv) => argv[0].length > 0),
    z.strictObject({ script: z.string() }),
  ]),
  /** Wall-clock limit of the command, in seconds. */
  timeoutSec: z.number().int().positive().optional(),
  /** Shell the command runs in. */
  shell: SshShellSpecSchema.optional(),
  /** Exit codes that are a valid answer; defaults to `[0]`. */
  okExitCodes: SshExitCodesSchema.optional(),
  /** Refuse a profile remap after the caller resolved its target. */
  expectedHostKeyFingerprint:
    SshProfileSchema.shape.hostKeyFingerprint.optional(),
});

export const SshExecArgsSchema = SshCommandArgsSchema;

export type SshExecArgs = z.input<typeof SshExecArgsSchema>;

/** Arguments of `pipeExec`. */
export const SshPipeArgsSchema = SshCommandArgsSchema.extend({
  /** Literal text, a logical secret reference, or text with secret bindings. */
  localPrefix: z.union([
    z.strictObject({
      secretRef: SecretRefSchema,
      /** Remove every CR and LF from the resolved value before sending it. */
      stripNewlines: z.boolean().optional(),
    }),
    z.strictObject({
      text: z.string(),
      /** Logical references for {{secret:name}} placeholders in text. */
      secretReferences: z.record(z.string().min(1), SecretRefSchema).optional(),
    }),
  ]),
});

export type SshPipeArgs = z.input<typeof SshPipeArgsSchema>;

/** Arguments of `writeFile`. */
export const SshWriteFileArgsSchema = z.strictObject({
  /** Path of the file on the target host. */
  path: z.string().min(1),
  /** File content, written as UTF-8; may contain {{secret:name}} placeholders. */
  content: z.string(),
  /** Logical references keyed by secret placeholder name. */
  secretReferences: z.record(z.string().min(1), SecretRefSchema).optional(),
  /** Octal file mode applied after the content is in place, e.g. `0644`. */
  mode: z
    .string()
    .regex(/^[0-7]{3,4}$/)
    .optional(),
  /** Numeric remote user/group IDs. */
  owner: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  group: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  /** Wall-clock limit of the write, in seconds. */
  timeoutSec: z.number().int().positive().optional(),
});

export type SshWriteFileArgs = z.input<typeof SshWriteFileArgsSchema>;

/** Result of a remote command. */
export interface SshExecResult {
  /** Host the command ran on. */
  host: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/** Result of the transport probe. */
export interface SshProbeResult {
  host: string;
  user: string;
  reachable: boolean;
  hostKeyVerified: boolean;
}

/** A bound SSH target: the remote operations of one profile. */
export interface SshTarget {
  /** Run one command on the target host. */
  exec(args: SshExecArgs): Promise<SshExecResult>;
  /** Run one command with literal or secret-backed stdin. */
  pipeExec(args: SshPipeArgs): Promise<SshExecResult>;
  /** Write a file on the target host over SFTP. */
  writeFile(args: SshWriteFileArgs): Promise<void>;
}

/**
 * Build the SSH model and its target helper.
 *
 * The transport and the profile registry are injected so the model can be
 * exercised without a network and without the deployment configuration.
 */
export function createSshModel(
  transport: SshTransport,
  registry: SshProfileRegistry,
  secrets: Pick<SecretStore, "resolve"> = secretStore,
) {
  /**
   * Resolve the profile named by the spec.
   *
   * The resolution is journaled: the journal then records which host the
   * command ran against, and a replay uses the recorded profile even when
   * the configuration changed since.
   */
  const resolveProfile = async (
    ctx: restate.ObjectContext | restate.ObjectSharedContext,
    name: string,
    expectedHostKeyFingerprint?: string,
  ): Promise<SshProfile> => {
    const profile = await ctx.run("resolve-profile", () => {
      try {
        return registry.resolve(name);
      } catch (error) {
        throw new restate.TerminalError(
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    if (
      expectedHostKeyFingerprint !== undefined &&
      profile.hostKeyFingerprint !== expectedHostKeyFingerprint
    ) {
      throw new restate.TerminalError(
        "SSH profile no longer resolves to the expected host",
      );
    }
    return profile;
  };

  const runOptions = (args: {
    timeoutSec?: number;
    shell?: ShellSpec;
  }): SshRunOptions => ({
    timeoutSec: args.timeoutSec,
    shell: args.shell,
  });

  const ssh = defineModel({
    name: "Ssh",
    spec: SshSpecSchema,
    snapshotSpec: (spec) => ({ ...spec }),
    description:
      "SSH transport: resolves a configured connection profile and runs remote commands.",

    refresh: {
      handler: async ({ ctx, spec }) => {
        const profile = await resolveProfile(ctx, spec.profile);
        await ctx.run("probe", () => transport.probe(profile));
        return {
          converged: true,
          observed: {
            host: profile.host,
            user: profile.user,
            reachable: true,
            hostKeyVerified: true,
          },
        };
      },
    },

    apply: {
      handler: async ({ ctx, spec }): Promise<SshProbeResult> => {
        const profile = await resolveProfile(ctx, spec.profile);
        await ctx.run("connect", () => transport.probe(profile));
        return {
          host: profile.host,
          user: profile.user,
          reachable: true,
          hostKeyVerified: true,
        };
      },
    },

    methods: {
      exec: {
        kind: "shared",
        args: SshExecArgsSchema,
        handler: async ({ ctx, spec, args }): Promise<SshExecResult> => {
          const profile = await resolveProfile(
            ctx,
            spec.profile,
            args.expectedHostKeyFingerprint,
          );
          const result = await ctx.run("exec", () =>
            transport.exec(profile, args.command, runOptions(args)),
          );
          assertOk(
            Array.isArray(args.command) ? args.command[0] : "script",
            result,
            args.okExitCodes,
          );
          return { host: profile.host, ...result };
        },
      },

      pipeExec: {
        kind: "shared",
        args: SshPipeArgsSchema,
        handler: async ({ ctx, spec, args }): Promise<SshExecResult> => {
          const profile = await resolveProfile(
            ctx,
            spec.profile,
            args.expectedHostKeyFingerprint,
          );
          const result = await ctx.run("pipe-exec", async () => {
            const input = args.localPrefix;
            const options = runOptions(args);
            if ("text" in input && input.secretReferences === undefined) {
              const text = await resolveSecretTemplate(input.text, {}, (ref) =>
                secrets.resolve(ref),
              );
              return await transport.pipe(profile, text, args.command, options);
            }

            const resolved = new Set<string>();
            const resolve = async (ref: string) => {
              let value: string;
              try {
                value = await secrets.resolve(ref);
              } catch {
                throw new Error(`Unable to resolve SSH stdin secret (${ref})`);
              }
              if (value !== "") resolved.add(value);
              return value;
            };
            let text: string;
            if ("secretRef" in input) {
              text = await resolve(input.secretRef);
              if (input.stripNewlines) {
                text = text.replace(/[\r\n]/g, "");
                if (text !== "") resolved.add(text);
              }
            } else {
              text = await resolveSecretTemplate(
                input.text,
                input.secretReferences ?? {},
                resolve,
              );
            }

            try {
              const { exitCode, stdout } = await transport.pipe(
                profile,
                text,
                args.command,
                options,
              );
              if (exitCode !== 0) return { exitCode, stdout: "", stderr: "" };
              // Secret-consuming commands must project only safe metadata on
              // success. Discard diagnostics and scrub verbatim echoes here.
              let safeOutput = stdout;
              for (const value of resolved) {
                safeOutput = safeOutput.replaceAll(value, "[redacted]");
              }
              return { exitCode, stdout: safeOutput, stderr: "" };
            } catch {
              throw new Error("Secret-bearing SSH command failed");
            }
          });
          assertOk(
            Array.isArray(args.command) ? args.command[0] : "script",
            result,
            args.okExitCodes,
          );
          return { host: profile.host, ...result };
        },
      },

      writeFile: {
        kind: "shared",
        args: SshWriteFileArgsSchema,
        handler: async ({ ctx, spec, args }): Promise<void> => {
          const profile = await resolveProfile(ctx, spec.profile);
          await ctx.run("write-file", async () => {
            const content = await resolveSecretTemplate(
              args.content,
              args.secretReferences ?? {},
              (ref) => secrets.resolve(ref),
            );
            const options = {
              mode: args.mode,
              owner: args.owner,
              group: args.group,
              timeoutSec: args.timeoutSec,
            };
            if (args.secretReferences === undefined) {
              return await transport.writeFile(
                profile,
                args.path,
                content,
                options,
              );
            }
            try {
              await transport.writeFile(profile, args.path, content, options);
            } catch {
              throw new Error("Secret-bearing SSH file write failed");
            }
          });
        },
      },
    },
  });

  /**
   * Bind the model to a configured profile.
   *
   * The returned target carries the profile name; the model resolves the
   * connection details when the call runs.
   */
  function sshTarget(ctx: restate.ObjectContext, profile?: string): SshTarget {
    let name: string;
    try {
      name = profile ?? registry.defaultName();
    } catch (error) {
      throw new restate.TerminalError(
        error instanceof Error ? error.message : String(error),
      );
    }
    const client = ctx.objectClient(ssh, name);
    return {
      exec: (args) => client.exec({ spec: { profile: name }, ...args }),
      pipeExec: (args) => client.pipeExec({ spec: { profile: name }, ...args }),
      writeFile: (args) =>
        client.writeFile({ spec: { profile: name }, ...args }),
    };
  }

  return { ssh, sshTarget };
}

const deployment = createSshModel(nodeSshTransport, sshProfileRegistry);

/** The SSH model of this deployment. */
export const ssh = deployment.ssh;

/** Bind the SSH model to a configured profile. */
export const sshTarget = deployment.sshTarget;
