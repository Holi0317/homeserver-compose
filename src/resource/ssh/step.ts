import * as z from "zod";

const SCRIPT_INTERPRETERS = {
  bash: ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "{0}"],
  sh: ["sh", "-e", "{0}"],
  python: ["python3", "{0}"],
} as const;

type Interpreter = keyof typeof SCRIPT_INTERPRETERS;

function hasScriptPlaceholder(argv: readonly string[]): boolean {
  const first = argv.indexOf("{0}");
  return first !== -1 && first === argv.lastIndexOf("{0}");
}

const ShellSchema = z
  .union([
    z.enum(Object.keys(SCRIPT_INTERPRETERS) as Interpreter[]),
    z.array(z.string()).refine(hasScriptPlaceholder, {
      message:
        "A custom script interpreter template needs exactly one '{0}' word",
    }),
  ])
  .default("bash");

export function interpreterArgv(
  shell: z.input<typeof ShellSchema> = "bash",
): readonly string[] {
  if (typeof shell === "string") return SCRIPT_INTERPRETERS[shell];
  return shell;
}

/**
 * Specify what to execute. This means either argv or script + shell.
 */
const RunSchema = z.union([
  z.strictObject({
    script: z.never().optional(),
    shell: z.never().optional(),
    argv: z
      .array(z.string())
      .min(1)
      .refine((argv) => argv[0] !== "" && !argv.includes("{0}")),
  }),
  z.strictObject({
    argv: z.never().optional(),
    script: z.string().min(1),
    shell: ShellSchema,
  }),
]);

/**
 * Environment variable key
 */
export const EnvironKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
  error: "Invalid shell environment variable name",
});

export const UmaskSchema = z.string().regex(/^[0-7]{1,4}$/);

/**
 * Process exit code
 */
export const ProcExitCodeSchema = z.int().min(0).max(255);

export const SshStepSchema = z.strictObject({
  run: RunSchema,
  /** Overrides for the runner's base environment. */
  env: z.record(EnvironKeySchema, z.string()).optional(),
  /** Working directory of the remote process. */
  cwd: z.string().min(1).optional(),
  umask: UmaskSchema.optional(),
  /** Defaults to 300 seconds for exec or 120 seconds for pipeExec. */
  timeoutSec: z.int().positive().optional(),
  /** Exit codes accepted in addition to zero, or "any" for any normal exit. */
  okExitCodes: z
    .union([z.array(ProcExitCodeSchema), z.literal("any")])
    .optional(),
});
export type SshStep = z.input<typeof SshStepSchema>;
