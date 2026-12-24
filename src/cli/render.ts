import type { InvocationDetail, InvocationRow } from "./restate.ts";

export function printJson(
  stdout: (text: string) => void,
  value: unknown,
): void {
  stdout(`${JSON.stringify(value, null, 2)}\n`);
}

export function formatStatus(row: InvocationDetail): string {
  const lines = [
    `Invocation: ${row.id}`,
    `Target: ${row.target}`,
    `Status: ${row.status}`,
    `Created: ${row.created_at ?? "unknown"}`,
    `Modified: ${row.modified_at ?? "unknown"}`,
  ];
  if (row.completed_at !== undefined && row.completed_at !== null) {
    lines.push(`Completed: ${row.completed_at}`);
  }
  if (row.completion_result !== undefined && row.completion_result !== null) {
    lines.push(`Result: ${row.completion_result}`);
  }
  if (row.last_failure !== undefined && row.last_failure !== null) {
    lines.push(`Last failure: ${row.last_failure}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatRuns(rows: InvocationRow[]): string {
  if (rows.length === 0) return "No matching invocations found.\n";
  const header = "ID\tSTATUS\tTARGET\tCREATED";
  const values = rows.map((row) =>
    [row.id, row.status, row.target, String(row.created_at ?? "")].join("\t"),
  );
  return `${[header, ...values].join("\n")}\n`;
}
