import { readFile } from "node:fs/promises";
import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { ghosttyTerminfo } from "../app/machine/terminfo.ts";
import { modelRoutes } from "../lib/model.ts";
import { terminfo, type TerminfoSpec } from "./terminfo.ts";

interface ExecCall {
  command: string[] | { script: string };
}

interface PipeCall {
  command: { script: string };
  localPrefix: { text: string };
}

function fakeContext(installed: boolean, key = "xterm-ghostty") {
  const state = { installed };
  const execs: ExecCall[] = [];
  const pipes: PipeCall[] = [];
  const ctx = {
    key,
    date: { now: async () => Date.UTC(2026, 11, 21) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async () => null,
    set: () => undefined,
    clear: () => undefined,
    objectClient() {
      return {
        exec: async (input: { command: ExecCall["command"] }) => {
          execs.push({ command: input.command });
          return {
            host: "athena.example",
            stdout: "",
            stderr: "",
            exitCode: state.installed ? 0 : 1,
          };
        },
        pipeExec: async (input: PipeCall) => {
          pipes.push(input);
          state.installed = true;
          return {
            host: "athena.example",
            stdout: "",
            stderr: "",
            exitCode: 0,
          };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, execs, pipes };
}

const routes = modelRoutes(terminfo);

const spec: TerminfoSpec = {
  ssh: "athena",
  source: "# generated terminfo source\n",
};

it("refresh probes the entry with infocmp and reports convergence", async ({
  expect,
}) => {
  const installed = fakeContext(true);
  const missing = fakeContext(false);

  const before = await routes.object.refresh(installed.ctx, { spec });
  const after = await routes.object.refresh(missing.ctx, { spec });

  expect(before).toEqual({ converged: true, observed: { installed: true } });
  expect(after).toEqual({ converged: false, observed: { installed: false } });
  expect(installed.execs[0].command).toEqual([
    "infocmp",
    "-x",
    "xterm-ghostty",
  ]);
});

it("apply compiles the source through tic when the entry is missing", async ({
  expect,
}) => {
  const { ctx, execs, pipes } = fakeContext(false);

  const result = await routes.object.apply(ctx, { spec });

  expect(result).toEqual({ changed: true });
  // probe, then the post-apply refresh probe after tic flipped the state
  expect(execs).toHaveLength(2);
  expect(pipes).toHaveLength(1);
  expect(pipes[0].localPrefix.text).toBe(spec.source);
  expect(pipes[0].command.script).toContain("tic -x -o /usr/share/terminfo");
  expect(pipes[0].command.script).toContain('rm -f "$t"');
});

it("compiles the checked-in Ghostty source on demand", async ({ expect }) => {
  const { ctx, pipes } = fakeContext(false);
  await routes.object.apply(ctx, { spec: ghosttyTerminfo.spec });
  const source = await readFile(
    new URL("../../files/terminfo/xterm-ghostty", import.meta.url),
    "utf8",
  );
  expect(pipes[0]?.localPrefix.text).toBe(source);
});

it("apply is a no-op when the entry already resolves", async ({ expect }) => {
  const { ctx, execs, pipes } = fakeContext(true);

  const result = await routes.object.apply(ctx, { spec });

  expect(result).toEqual({ changed: false });
  expect(pipes).toHaveLength(0);
  // probe plus the post-apply refresh probe, never a tic run
  expect(execs).toHaveLength(2);
});

it("rejects an object key that is not a terminfo entry name", async ({
  expect,
}) => {
  const { ctx } = fakeContext(true, "bad entry/name");

  await expect(() => routes.object.refresh(ctx, { spec })).rejects.toThrow(
    /invalid terminfo entry name/,
  );
});
