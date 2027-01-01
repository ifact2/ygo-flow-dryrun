// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Node-side runtime for the dry-run library: SQL.js + cards.cdb + scripts.
 * One runtime is reused for all requests (stateless between requests).
 */
import * as fs from 'node:fs';
import initSqlJs from 'sql.js';
import { SqljsCardReader } from '../card-reader';
import { DirScriptReader } from '../script-reader';
import { CardDatabase } from './cards';
import type { DryrunInfra } from './dryrun';

export interface DryrunRuntime extends DryrunInfra {
  SQL: any;
  cardsPath: string;
  scriptDir: string;
  /** closes the sql.js card database once the server exits */
  close: () => void;
}

export async function createDryrunRuntime(opts: { cardsPath: string; scriptDir: string }): Promise<DryrunRuntime> {
  const SQL = await initSqlJs();
  const cardsBytes = fs.readFileSync(opts.cardsPath);
  const cardDb = new CardDatabase(SQL, new Uint8Array(cardsBytes));
  const finalized: any = SqljsCardReader(SQL, new Uint8Array(cardsBytes));
  const apply = finalized.apply.bind(finalized);
  const cardReader = (cardId: number) => apply(cardId);
  const scriptReader = DirScriptReader(opts.scriptDir);
  return {
    SQL, cardDb, cardReader, scriptReader,
    cardsPath: opts.cardsPath, scriptDir: opts.scriptDir,
    close: () => { try { finalized.finalize?.(); } catch {} cardDb.close(); },
  };
}
