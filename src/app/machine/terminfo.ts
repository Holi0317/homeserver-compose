import { readFileSync } from "node:fs";
import type { TerminfoResource } from "../../resource/terminfo.ts";

/**
 * Instance port of the swamp pair models/node/athena.yaml (file copy) and
 * models/bootstrap/install-ghostty-terminfo.yaml (tic script): the checked-in
 * Ghostty terminfo source is compiled on the host when the entry is missing.
 * The source stays the single checked-in copy under files/terminfo.
 */
export const ghosttyTerminfo: TerminfoResource = {
  key: "xterm-ghostty",
  spec: {
    ssh: "athena",
    source: readFileSync(
      new URL("../../../files/terminfo/xterm-ghostty", import.meta.url),
      "utf8",
    ),
  },
};
