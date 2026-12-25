import { Option } from "@commander-js/extra-typings";
import * as z from "zod";

export const inputOption = () =>
  new Option("--input <json>", "Inline JSON input value");
export const inputFileOption = () =>
  new Option(
    "--input-file <path>",
    "Path to a JSON input file (preferred for multiline specs)",
  );
export const ingressUrlOption = () =>
  new Option(
    "--ingress-url <url>",
    "Restate ingress URL (default: $LAB_INGRESS_URL or http://127.0.0.1:8080)",
  );
export const adminUrlOption = () =>
  new Option(
    "--admin-url <url>",
    "Restate admin URL (default: $LAB_ADMIN_URL or http://127.0.0.1:9070)",
  );
export const jsonOption = () =>
  new Option("--json", "Print machine-readable JSON output");

const nonempty = z.string().min(1);
export const parsePositional = (value: string) => nonempty.parse(value);
