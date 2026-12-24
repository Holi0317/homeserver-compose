import type * as restate from "@restatedev/restate-sdk";
import {
  systemdUnit,
  type SystemdUnitResource,
  type UnitProcess,
} from "../resource/systemd/unit.ts";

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
