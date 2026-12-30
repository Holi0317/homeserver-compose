import { hash } from "node:crypto";

/** Hash UTF-8 text or raw bytes, returning lowercase hex by default. */
export function sha256(
  content: string | Uint8Array,
  encoding: "hex" | "base64" = "hex",
): string {
  return hash("sha256", content, encoding);
}

/** Read the lowercase hex digest at the start of `sha256sum` output. */
export function digestFromShaOutput(stdout: string): string | null {
  return /^\s*([a-f0-9]{64})(?=\s|$)/.exec(stdout)?.[1] ?? null;
}
