import * as restate from "@restatedev/restate-sdk";
import type { FileResource } from "../../resource/file/service.ts";
import type { WorkflowScope } from "../../runtime/workflow.ts";
import { applyManagedFile as managedFile } from "../file.ts";

const ghosttyTerminfo = {
  key: "/usr/local/share/xterm-ghostty.terminfo",
  spec: {
    ssh: "athena",
    mode: "0644",
    owner: "0",
    group: "0",
    sourcePath: "terminfo/xterm-ghostty",
  },
} satisfies FileResource;

export async function installGhosttyTerminfo(
  scope: WorkflowScope,
): Promise<void> {
  await managedFile(scope, ghosttyTerminfo);
  const result = await scope.ssh(ghosttyTerminfo.spec.ssh).exec({
    command: ["tic", "-x", "-o", "/usr/share/terminfo", ghosttyTerminfo.key],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) {
    throw new restate.TerminalError(
      `Ghostty terminfo compilation failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
}
