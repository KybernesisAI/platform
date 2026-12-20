#!/usr/bin/env node
/**
 * Give a dual package's root the type of its default export.
 *
 * buzz, notify and artifacts are an eve extension AND a library. At run time
 * the package root is eve's extension entry (`dist/index.mjs`, written by
 * `eve extension build`, whose default export is the extension); its types are
 * the library's `dist/index.d.ts`, written by tsc afterwards. Since eve 1.7 an
 * extension mounts only from a package root (`export { default } from
 * "@kybernesis/buzz"`), so the root's types must carry that default too, or
 * every agent's tsc fails on its mount. Run after tsc, in the package folder.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const types = "dist/index.d.ts";
const line = 'export { default } from "./extension/extension.js";';
if (!existsSync(types) || !existsSync("dist/extension/extension.d.ts")) {
  console.error(`root-default-types: ${process.cwd()} has no ${types} or dist/extension/extension.d.ts; build first.`);
  process.exit(1);
}
const source = readFileSync(types, "utf8");
if (!source.includes(line)) writeFileSync(types, `${source.trimEnd()}\n// The root is eve's extension entry at run time: its default is the extension.\n${line}\n`);
