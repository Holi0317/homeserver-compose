import { runLabCli } from "../src/cli.ts";

process.exitCode = await runLabCli(process.argv.slice(2));
