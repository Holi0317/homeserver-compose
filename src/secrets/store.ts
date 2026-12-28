import * as z from "zod";
import { onePassword } from "./onepassword.ts";

/** A logical name, independent of the provider's vault, path or field. */
export const SecretRefSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:[-/][a-z0-9]+)*$/);
export type SecretRef = z.infer<typeof SecretRefSchema>;

export type SecretMetadata = Readonly<Record<string, string>>;

/** Worker-local operations. Call only inside the consuming activity. */
export interface SecretStore {
  resolve(ref: SecretRef): Promise<string>;
  verify(ref: SecretRef): Promise<void>;
  exists(ref: SecretRef): Promise<boolean>;
  inspect(
    ref: SecretRef,
  ): Promise<{ metadata: SecretMetadata; hasValue: boolean } | null>;
  /** Create without editing an existing item; fail if the destination exists. */
  create(
    ref: SecretRef,
    value: string,
    metadata?: SecretMetadata,
  ): Promise<void>;
}

export const secretStore: SecretStore = onePassword;
