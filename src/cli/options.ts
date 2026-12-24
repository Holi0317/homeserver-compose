import * as z from "zod";

export const inputOption = z
  .string()
  .optional()
  .describe("Inline JSON input value");

export const inputFileOption = z
  .string()
  .optional()
  .describe("Path to a JSON input file (preferred for multiline specs)");

export const ingressUrlOption = z
  .string()
  .optional()
  .describe(
    "Restate ingress URL (default: $LAB_INGRESS_URL or http://127.0.0.1:8080)",
  );

export const adminUrlOption = z
  .string()
  .optional()
  .describe(
    "Restate admin URL (default: $LAB_ADMIN_URL or http://127.0.0.1:9070)",
  );

export const jsonOption = z
  .boolean()
  .optional()
  .describe("Print machine-readable JSON output");
