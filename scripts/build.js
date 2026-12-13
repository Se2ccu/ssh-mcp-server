#!/usr/bin/env node

import { execSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, "..");
const buildFile = join(rootDir, "build", "index.js");

// Run TypeScript compiler
console.log("Building TypeScript...");
execSync("tsc", { stdio: "inherit", cwd: rootDir });

// The console is plain HTML/CSS/JS; tsc does not copy it, but the published
// package ships only build/**, so it has to live next to the compiled router.
const webAssetsDir = join(rootDir, "web");
const buildWebDir = join(rootDir, "build", "web");
if (existsSync(webAssetsDir)) {
  rmSync(buildWebDir, { recursive: true, force: true });
  cpSync(webAssetsDir, buildWebDir, { recursive: true });
  console.log("Copied web console assets to build/web");
}

// Make executable on Unix-like systems (Linux, macOS, etc.)
if (process.platform !== "win32") {
  try {
    chmodSync(buildFile, 0o755);
    console.log("Made build/index.js executable");
  } catch (error) {
    console.warn(
      "Warning: Could not set executable permissions:",
      error.message
    );
  }
} else {
  console.log("Skipping chmod on Windows");
}

console.log("Build complete!");
