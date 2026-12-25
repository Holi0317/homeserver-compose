import type * as restate from "@restatedev/restate-sdk";
import { file, type FileResource } from "../resource/file/service.ts";

/** Converge one file instance; specs stay attached to their app declarations. */
export function managedFile(
  ctx: restate.WorkflowContext,
  resource: FileResource,
) {
  return {
    apply: () =>
      ctx.objectClient(file, resource.key).apply({ spec: resource.spec }),
  };
}
