#!/usr/bin/env node
// Thin launcher so `sparra` works as an installed bin without a build step.
// It runs the TypeScript CLI through tsx as an async child (signals forwarded; see lib/launch.mjs).
import { fromBin, launch, tsxBin } from "./lib/launch.mjs";

launch(tsxBin(import.meta.url), [fromBin(import.meta.url, "../src/cli.ts"), ...process.argv.slice(2)]);
