import {
  systemdUnit,
  type SystemdUnitResource,
  type UnitProcess,
} from "../resource/systemd/unit.ts";
import type { WorkflowScope } from "../runtime/workflow.ts";

/** Converge one unit instance; process options live at workflow call sites. */
export function unit(
  scope: WorkflowScope,
  resource: SystemdUnitResource,
  process: UnitProcess = {},
) {
  return scope.apply(systemdUnit, resource.key, {
    spec: resource.spec,
    ...process,
  });
}
