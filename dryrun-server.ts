#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Entrypoint for the ygo-core-dryrun sidecar.
 *
 * Environment:
 *   CORE_DRYRUN_HOST (default 0.0.0.0)
 *   CORE_DRYRUN_PORT (default 7924)
 *   CORE_DRYRUN_TOKEN or CORE_DRYRUN_TOKEN_FILE - shared token required from clients
 *   CORE_DRYRUN_MAX_CONCURRENT (default 1) - simultaneous /dryrun|/counterfactual executions
 *   CORE_DRYRUN_MAX_QUEUE (default 8) - waiters allowed before 503 busy (m45 backpressure)
 *   YGOPRO_DIR (default /app/ygopro) - must contain cards.cdb + script/
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startDryrunServer } from './src/dryrun/server';

function pickToken(): string {
  const direct = process.env.CORE_DRYRUN_TOKEN || '';
  if (direct.trim()) return direct.trim();
  const f = process.env.CORE_DRYRUN_TOKEN_FILE || '';
  if (f.trim()) {
    try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) {
      console.error('cannot read CORE_DRYRUN_TOKEN_FILE: ' + (e as Error).message);
    }
  }
  return '';
}

async function main() {
  const ygoproDir = process.env.YGOPRO_DIR || '/app/ygopro';
  const cardsPath = process.env.CORE_DRYRUN_CARDS || path.join(ygoproDir, 'cards.cdb');
  const scriptDir = process.env.CORE_DRYRUN_SCRIPTS || path.join(ygoproDir, 'script');
  const port = parseInt(process.env.CORE_DRYRUN_PORT || '7924', 10);
  const host = process.env.CORE_DRYRUN_HOST || '0.0.0.0';
  const token = pickToken();
  if (!token) console.error('WARNING: no CORE_DRYRUN_TOKEN(_FILE) configured; /dryrun is unauthenticated (compose network only)');
  const s = await startDryrunServer({
    host, port, token, cardsPath, scriptDir,
    verbose: process.env.CORE_DRYRUN_VERBOSE === '1',
    maxBodyBytes: parseInt(process.env.CORE_DRYRUN_MAX_BODY_BYTES || String(128 * 1024 * 1024), 10),
    maxConcurrent: parseInt(process.env.CORE_DRYRUN_MAX_CONCURRENT || '1', 10),
    maxQueue: parseInt(process.env.CORE_DRYRUN_MAX_QUEUE || '8', 10),
  });
  console.log(JSON.stringify({ ok: true, listening: { host, port: s.port }, cards: cardsPath, scripts: scriptDir, auth: !!token }));
  const shutdown = () => { s.close().then(() => process.exit(0)).catch(() => process.exit(1)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
