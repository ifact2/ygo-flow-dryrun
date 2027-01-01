// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Card lookup for dry-run offers/labels. Uses the same cards.cdb that the
 * srvpro2 / WindBot deployment uses (sql.js in-process).
 */
import type { SqlJsStatic } from 'sql.js';

export interface CardInfo {
  id: number;
  name: string;
  type: number;
  atk?: number;
  def?: number;
  level?: number;
  race?: number;
  attribute?: number;
  desc?: string;
}

export class CardDatabase {
  private db: any;
  private cache = new Map<number, CardInfo | null>();

  constructor(SQL: SqlJsStatic, cardsBytes: Uint8Array) {
    this.db = new (SQL as any).Database(cardsBytes);
  }

  get(id: number): CardInfo | null {
    if (!Number.isFinite(id) || id <= 0) return null;
    if (this.cache.has(id)) return this.cache.get(id) as CardInfo | null;
    let info: CardInfo | null = null;
    try {
      const res = this.db.exec(
        'SELECT d.id, d.type, d.atk, d.def, d.level, d.race, d.attribute, t.name, t.desc ' +
        'FROM datas d LEFT JOIN texts t ON t.id = d.id WHERE d.id = ' + Math.trunc(id) + ' LIMIT 1',
      );
      const values = res && res[0] && res[0].values && res[0].values[0];
      if (values) {
        info = {
          id: Number(values[0]) || id,
          type: Number(values[1]) || 0,
          atk: values[2] === null || values[2] === undefined ? undefined : Number(values[2]),
          def: values[3] === null || values[3] === undefined ? undefined : Number(values[3]),
          level: values[4] === null || values[4] === undefined ? undefined : Number(values[4]),
          race: values[5] === null || values[5] === undefined ? undefined : Number(values[5]),
          attribute: values[6] === null || values[6] === undefined ? undefined : Number(values[6]),
          name: values[7] ? String(values[7]) : 'card#' + id,
          desc: values[8] ? String(values[8]) : '',
        };
      }
    } catch {
      info = null;
    }
    this.cache.set(id, info);
    return info;
  }

  name(id: number): string {
    const info = this.get(id);
    return info && info.name ? info.name : 'card#' + id;
  }

  /** Look up a card by exact name (for flow `announce` declarations). */
  findByName(name: string): CardInfo | null {
    const nm = String(name || '').trim();
    if (!nm) return null;
    try {
      const safe = nm.replace(/'/g, "''");
      const res = this.db.exec("SELECT id FROM texts WHERE name = '" + safe + "' LIMIT 1");
      const values = res && res[0] && res[0].values && res[0].values[0];
      if (!values) return null;
      return this.get(Number(values[0]));
    } catch {
      return null;
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

export function typeNames(rawType: number): string[] {
  const t = Number(rawType) || 0;
  const names: string[] = [];
  const add = (bit: number, name: string) => { if (t & bit) names.push(name); };
  add(0x1, 'monster'); add(0x2, 'spell'); add(0x4, 'trap');
  add(0x10, 'normal'); add(0x20, 'effect'); add(0x40, 'fusion'); add(0x80, 'ritual');
  add(0x1000, 'tuner'); add(0x2000, 'synchro'); add(0x4000000, 'link');
  add(0x800000, 'xyz'); add(0x1000000, 'pendulum'); add(0x10000, 'quick_play');
  add(0x20000, 'continuous'); add(0x40000, 'equip'); add(0x80000, 'field');
  add(0x100000, 'counter'); add(0x200000, 'flip');
  return names;
}

export function positionName(p: number): string {
  const attack = (p & 0x3) !== 0;
  const faceUp = (p & 0x5) !== 0;
  if (attack) return faceUp ? 'face_up_attack' : 'face_down_attack';
  return faceUp ? 'face_up_defense' : 'face_down_defense';
}

/** Candidate position flag values in a select-position bitmask. */
export const POSITION_FLAGS = [0x1, 0x4, 0x8, 0x2];

export function positionsFromMask(mask: number): number[] {
  const out: number[] = [];
  for (const p of POSITION_FLAGS) {
    if (mask & p) out.push(p);
  }
  // fall back to known constants if mask uses other bits
  if (!out.length) {
    for (let b = 0; b < 16; b++) {
      if (mask & (1 << b)) out.push(1 << b);
    }
  }
  return out;
}
