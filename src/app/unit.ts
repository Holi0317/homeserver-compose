import type * as restate from "@restatedev/restate-sdk";
import {
  systemdUnit,
  type SystemdUnitResource,
  type UnitProcess,
} from "../resource/systemd/unit.ts";
import type { WorkflowScope } from "../runtime/workflow.ts";

/** Converge one unit instance; process options live at workflow call sites. */
export function unit(
  ctx: restate.WorkflowContext,
  resource: SystemdUnitResource,
) {
  return {
    apply: (opts: UnitProcess) =>
      ctx.objectClient(systemdUnit, resource.key).apply({
        spec: resource.spec,
        ...opts,
      }),
  };
}

/** Converge a resource through its workflow owner. */
export function applyUnit(
  scope: WorkflowScope,
  resource: SystemdUnitResource,
  process: UnitProcess = {},
) {
  return scope.apply(systemdUnit, resource.key, {
    spec: resource.spec,
    ...process,
  });
}
