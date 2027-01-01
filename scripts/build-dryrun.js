#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/* Build the dry-run sidecar (CommonJS) with tsc + copy wasm assets.
 * Usage: node scripts/build-dryrun.js
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
process.chdir(root);
execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.dryrun.json'], { stdio: 'inherit' });
const dst = path.join(root, 'dist-dryrun', 'src', 'vendor');
for (const d of ['wasm_cjs', 'wasm_esm']) {
  fs.mkdirSync(path.join(dst, d), { recursive: true });
  fs.cpSync(path.join(root, 'src', 'vendor', d), path.join(dst, d), { recursive: true });
}
console.log('built dist-dryrun');
