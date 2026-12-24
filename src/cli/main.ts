import { runLabCli } from "./index.ts";

process.exitCode = await runLabCli(process.argv.slice(2));
