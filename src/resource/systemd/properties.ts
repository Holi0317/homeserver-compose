import * as z from "zod";

/** Validate the literal key=value lines from systemctl show for one unit. */
export function parseSystemctlShow<T extends z.ZodType>(
  stdout: string,
  schema: T,
) {
  const properties: Record<string, string> = Object.create(null);
  for (const line of stdout.split("\n")) {
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals);
    if (Object.hasOwn(properties, key)) {
      return {
        success: false as const,
        error: new z.ZodError([
          {
            code: "custom",
            path: [key],
            message: "Duplicate systemctl property",
          },
        ]),
      };
    }
    properties[key] = line.slice(equals + 1);
  }
  return z.safeParse(schema, properties);
}
