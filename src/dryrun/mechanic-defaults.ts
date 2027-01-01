// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Deterministic defaults for prompts WindBot / ExternalPilot never route to the
 * controller (select_place after a summon/set/field-spell, select_tribute ...).
 * In a live duel WindBot's own AI answers these without consulting the LLM/flow.
 * The dry-run needs the same steps to get to the next flow-relevant prompt.
 *
 * These are ASSUMPTIONS, not "the" answer: callers get a warning
 * (mechanic_auto_default) whenever one is used.
 */
import { IndexResponse } from 'ygopro-msg-encode';
import { promptOfMessage } from './offers';

export function mechanicDefaultResponse(msg: any, promptInput?: string): Uint8Array | null {
  const prompt = promptInput || promptOfMessage(msg);
  try {
    if (prompt === 'select_place') {
      const places = typeof msg.getSelectablePlaces === 'function' ? msg.getSelectablePlaces() : [];
      if (!places.length) return null;
      const count = Math.max(1, Number(msg.count) || 1);
      return msg.prepareResponse(places.slice(0, count));
    }
    if (prompt === 'select_tribute') {
      const cards = Array.isArray(msg.cards) ? msg.cards : [];
      const n = Math.max(1, Number(msg.min) || 1);
      if (cards.length < n) return null;
      // defaultResponse (cancel) first if the engine offers cancellation
      if (typeof msg.defaultResponse === 'function') {
        const d = msg.defaultResponse();
        if (d) return d;
      }
      return msg.prepareResponse(cards.slice(0, n).map((_: any, i: number) => IndexResponse(i)));
    }
    if (typeof msg.defaultResponse === 'function') {
      const d = msg.defaultResponse();
      return d || null;
    }
    return null;
  } catch {
    return null;
  }
}

export const MECHANIC_PROMPTS = [
  'select_place', 'select_tribute', 'select_unselect_card', 'select_counter',
  'announce_card', 'announce_number', 'announce_attrib', 'announce_race',
  'announce_level', 'sort_card', 'select_yesno', 'rock_paper_scissors',
  'select_sum', 'select_disfield',
];
