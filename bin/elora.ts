#!/usr/bin/env -S -u BUN_OPTIONS bun --no-env-file --config=/dev/null
import { main } from "../src/cli.ts";

process.exitCode = await main(Bun.argv.slice(2));
