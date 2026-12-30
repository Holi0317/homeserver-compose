import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import type { ModelContext } from "../../runtime/model.ts";

const FILES_ROOT = resolve(import.meta.dirname, "../../../files");

/** A portable path to a checked-in file under the repository's files/ root. */
export const RepoFilePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !win32.parse(path).root &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      !path.split("/").includes(".."),
    "Expected a path relative to files/ with no '..' segments",
  );

/** Read a checked-in UTF-8 asset once per invocation, including on replay. */
export async function readRepoFile(
  ctx: ModelContext,
  sourcePath: string,
): Promise<string> {
  return await ctx.run("read-repo-file", async () => {
    // Resolve symlinks before reading. The worker's checkout is trusted and
    // must not be writable by callers supplying a resource spec.
    const path = await realpath(join(FILES_ROOT, sourcePath)).catch(
      (error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))
        ) {
          throw new TerminalError(`Cannot resolve file source: ${sourcePath}`);
        }
        throw error;
      },
    );
    const fromRoot = relative(FILES_ROOT, path);
    if (
      !fromRoot ||
      fromRoot === ".." ||
      fromRoot.startsWith(`..${sep}`) ||
      isAbsolute(fromRoot)
    ) {
      throw new TerminalError(
        `File source must be inside files/: ${sourcePath}`,
      );
    }
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!(await handle.stat()).isFile()) {
        throw new TerminalError(
          `File source is not a regular file: ${sourcePath}`,
        );
      }
      const bytes = await handle.readFile();
      if (!isUtf8(bytes)) {
        throw new TerminalError(`File source is not UTF-8: ${sourcePath}`);
      }
      return bytes.toString("utf8");
    } finally {
      await handle.close();
    }
  });
}
