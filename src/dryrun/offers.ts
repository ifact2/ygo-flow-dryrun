// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Turns ocgcore Ocgcore response-request messages into the WindBot-shaped
 * prompt/params/offers the ygo-flow/1 interpreter consumes, and turns the
 * interpreter's choice ids back into ocgcore response buffers.
 */
import { IndexResponse } from 'ygopro-msg-encode';
import type { Offer, OfferCard } from './types';
import { CardDatabase, positionName, positionsFromMask, typeNames } from './cards';

export interface PromptView {
  prompt: string;
  params: Record<string, any>;
  offers: Offer[];
}

const IDLE_TYPE: Record<string, number> = {
  summon: 0, spsummon: 1, repos: 2, mset: 3, sset: 4, activate: 5,
};
const BATTLE_TYPE: Record<string, number> = { activate: 0, attack: 1, mp2: 2, end: 3 };

export function promptOfMessage(msg: any): string {
  const n = msg && msg.constructor ? msg.constructor.name : '';
  switch (n) {
    case 'YGOProMsgSelectIdleCmd': return 'select_idle';
    case 'YGOProMsgSelectBattleCmd': return 'select_battle';
    case 'YGOProMsgSelectCard': return 'select_card';
    case 'YGOProMsgSelectChain': return 'select_chain';
    case 'YGOProMsgSelectEffectYn': return 'select_effect_yn';
    case 'YGOProMsgSelectOption': return 'select_option';
    case 'YGOProMsgSelectPosition': return 'select_position';
    case 'YGOProMsgSelectPlace':
    case 'YGOProMsgSelectDisField': return 'select_place';
    case 'YGOProMsgSelectSum': return 'select_sum';
    case 'YGOProMsgSelectTribute': return 'select_tribute';
    case 'YGOProMsgSelectUnselectCard': return 'select_unselect_card';
    case 'YGOProMsgSelectCounter': return 'select_counter';
    case 'YGOProMsgAnnounceCard': return 'announce_card';
    case 'YGOProMsgAnnounceNumber': return 'announce_number';
    case 'YGOProMsgAnnounceAttrib': return 'announce_attrib';
    case 'YGOProMsgAnnounceRace': return 'announce_race';
    case 'YGOProMsgAnnounceLevel': return 'announce_level';
    case 'YGOProMsgSortCard': return 'sort_card';
    case 'YGOProMsgSelectYesNo': return 'select_yesno';
    case 'YGOProMsgRockPaperScissors': return 'rock_paper_scissors';
    default: return 'unknown:' + n;
  }
}

function makeCard(
  code: number, controller: number, sequence: number | undefined,
  cardDb: CardDatabase, viewPlayer: number, location?: number,
): OfferCard {
  const known = !!code && code > 0;
  const info = known ? cardDb.get(code) : null;
  const card: OfferCard = {
    known,
    seq: sequence ?? 0,
    controller: controller === viewPlayer ? 'you' : 'opponent',
    position: '',
  };
  if (typeof location === 'number' && Number.isFinite(location)) card.location = location;
  if (known) {
    card.id = code;
    card.name = info && info.name ? info.name : 'card#' + code;
    card.types = info ? typeNames(info.type) : [];
    card.atk = info && info.atk !== undefined ? info.atk : 0;
    card.def = info && info.def !== undefined ? info.def : 0;
    if (info && info.level) card.level = info.level;
  } else {
    card.name = 'unknown';
  }
  return card;
}

export function cardLabel(c: OfferCard | undefined): string {
  if (!c) return '?';
  const name = c.name || 'unknown';
  const parts: string[] = [];
  if (c.types && c.types.includes('monster')) {
    parts.push('atk ' + (c.atk ?? 0), 'def ' + (c.def ?? 0));
  }
  parts.push('seq ' + (c.seq ?? 0));
  return name + ' [' + parts.join(', ') + ']';
}

/**
 * Runtime parity with WindBot ExternalPilot.EffectText: `desc` is an effect
 * descriptor (code * 16 + offset); the card text is split on '|' and only the
 * matching segment is shown.  desc=0 / system descriptors (< base) have no
 * effect text.  Truncated to 220 chars + '...' exactly like the runtime.
 */
export function effectText(cardDb: CardDatabase, code: number, desc: number): string {
  try {
    const info = cardDb.get(code);
    if (!info || !info.desc) return '';
    if (!Number.isFinite(desc) || desc <= 0) return '';
    const base = code * 16;
    if (desc < base) return '';
    const offset = desc - base;
    const parts = info.desc.split('|');
    if (offset < 0 || offset >= parts.length) return '';
    let s = String(parts[offset] || '').trim();
    if (s.length > 220) s = s.slice(0, 220) + '...';
    return s;
  } catch {
    return '';
  }
}

/**
 * Runtime-parity chain offer label (ExternalPilot.TrySelectChain):
 * '连锁 i: <cardLabel> desc=<n>[ [强制发动]][ 效果文本约:<desc-segmented effect>]'.
 * Exported so jest can pin the same label shape the dryrun sends.
 */
export function chainOfferLabel(index: number, card: any, desc: any, forced: boolean,
                                cardDb: CardDatabase): string {
  const code = card && typeof card.id === 'number' ? card.id : 0;
  const eff = code ? effectText(cardDb, code, Number(desc ?? 0)) : '';
  return '连锁 ' + (index + 1) + ': ' + cardLabel(card) + ' desc=' + (desc ?? '')
    + (forced ? ' [强制发动]' : '') + (eff ? ' 效果文本约:' + eff : '');
}

export function buildPromptView(msg: any, cardDb: CardDatabase, viewPlayer: number, expanded = false): PromptView | null {
  const prompt = promptOfMessage(msg);
  const offers: Offer[] = [];

  if (prompt === 'select_idle') {
    const groups: Array<[string, string, string]> = [
      ['summon', 'summonableCards', '通常召唤'],
      ['spsummon', 'spSummonableCards', '特殊召唤'],
      ['repos', 'reposableCards', '变更表示形式'],
      ['mset', 'msetableCards', '盖放怪兽'],
      ['sset', 'ssetableCards', '盖放魔陷'],
      ['activate', 'activatableCards', '发动效果'],
    ];
    for (const [kind, field, prefix] of groups) {
      const cards = Array.isArray(msg[field]) ? msg[field] : [];
      for (let i = 0; i < cards.length; i++) {
        const sc = cards[i];
        const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
        let label = prefix + ' ' + cardLabel(card);
        if (kind === 'activate') {
          label += ' desc=' + (sc.desc ?? 0);
          const eff = effectText(cardDb, sc.code, sc.desc ?? 0);
          if (eff) label += ' 效果文本约:' + eff;
        }
        const offer: Offer = { id: kind + ':' + i, label, kind, card, card_id: sc.code };
        if (kind === 'activate') offer.desc = sc.desc;
        offers.push(offer);
      }
    }
    if (msg.canBp) offers.push({ id: 'battle', label: '进入战斗阶段', kind: 'battle' });
    if (msg.canEp) offers.push({ id: 'end', label: '结束主要阶段 / 结束回合', kind: 'end' });
    return {
      prompt,
      params: { can_battle_phase: !!msg.canBp, can_end_phase: !!msg.canEp },
      offers,
    };
  }

  if (prompt === 'select_battle') {
    const acts = Array.isArray(msg.activatableCards) ? msg.activatableCards : [];
    for (let i = 0; i < acts.length; i++) {
      const sc = acts[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      let label = '发动效果 ' + cardLabel(card) + ' desc=' + (sc.desc ?? 0);
      const eff = effectText(cardDb, sc.code, sc.desc ?? 0);
      if (eff) label += ' 效果文本约:' + eff;
      offers.push({ id: 'activate:' + i, label, kind: 'activate', card, card_id: sc.code, desc: sc.desc });
    }
    const atks = Array.isArray(msg.attackableCards) ? msg.attackableCards : [];
    for (let i = 0; i < atks.length; i++) {
      const sc = atks[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      offers.push({
        id: 'attack:' + i,
        label: '攻击 ' + cardLabel(card) + (sc.directAttack ? ' (可直接攻击)' : ''),
        kind: 'attack', card, card_id: sc.code,
      });
    }
    if (msg.canM2) offers.push({ id: 'mp2', label: '进入主要阶段2', kind: 'mp2' });
    if (msg.canEp) offers.push({ id: 'end', label: '结束战斗阶段', kind: 'end' });
    return {
      prompt,
      params: { can_main2: !!msg.canM2, can_end_phase: !!msg.canEp },
      offers,
    };
  }

  if (prompt === 'select_card') {
    const cards = Array.isArray(msg.cards) ? msg.cards : [];
    for (let i = 0; i < cards.length; i++) {
      const sc = cards[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      offers.push({ id: 'c' + i, label: '候选 c' + i + ' = ' + cardLabel(card), kind: 'card', card, card_id: sc.code });
    }
    return {
      prompt,
      params: {
        min: msg.min ?? 0, max: msg.max ?? 0, hint: 0, hint_name: '',
        cancelable: !!msg.cancelable,
      },
      offers,
    };
  }

  if (prompt === 'select_effect_yn') {
    offers.push({ id: 'yes', label: '发动（是）', kind: 'yes' });
    offers.push({ id: 'no', label: '不发动（否）', kind: 'no' });
    return {
      prompt,
      params: { desc: msg.desc ?? 0, card: makeCard(msg.code, msg.controller, msg.sequence, cardDb, viewPlayer) },
      offers,
    };
  }

  // 0.7.47: YGOProMsgSelectYesNo (Duel.SelectYesNo) is an *optional resolution*
  // confirmation used by many card scripts (e.g. 黑寡妇抓锚's "take control?").
  // Leaving it unsupported made the deterministic mechanic default answer NO to
  // every such confirmation.  Expose it as a normal yes/no prompt instead.
  if (prompt === 'select_yesno') {
    offers.push({ id: 'yes', label: '是（确认/适用）', kind: 'yes' });
    offers.push({ id: 'no', label: '否（放弃）', kind: 'no' });
    return {
      prompt,
      params: { desc: msg.desc ?? 0 },
      offers,
    };
  }

  if (prompt === 'select_option') {
    const options = Array.isArray(msg.options) ? msg.options : [];
    for (let i = 0; i < options.length; i++) {
      offers.push({ id: String(options[i]), label: '选项 ' + i + ' (选择值 ' + options[i] + ')', kind: 'option' });
    }
    return { prompt, params: { option_ids: options }, offers };
  }

  if (prompt === 'select_position') {
    const positions = positionsFromMask(msg.positions ?? 0);
    for (let i = 0; i < positions.length; i++) {
      offers.push({
        id: 'p:' + i,
        label: '表示形式 ' + positionName(positions[i]) + ' (' + positions[i] + ')',
        kind: 'position',
      });
    }
    return {
      prompt,
      params: { card_id: msg.code ?? 0, card_name: msg.code ? cardDb.name(msg.code) : '' },
      offers,
    };
  }

  if (expanded) {
  // 0.7.47 offers audit: engine response prompts that used to fall through to
  // the mechanic default now get real offers (and encodeChoice below).
  if (prompt === 'select_place' || prompt === 'select_disfield') {
    const places = typeof msg.getSelectablePlaces === 'function' ? (msg.getSelectablePlaces() || []) : [];
    for (let i = 0; i < places.length; i++) {
      const pl: any = places[i] || {};
      offers.push({
        id: 'place:' + i,
        label: '选择区域 玩家' + (pl.player ?? '?') + ' 位置' + (pl.location ?? '?') + ' 格' + (pl.sequence ?? '?'),
        kind: 'place',
      });
    }
    return { prompt, params: { count: msg.count ?? 1, player: msg.player ?? 0, flag: msg.flag ?? 0 }, offers };
  }

  if (prompt === 'select_unselect_card') {
    const sel = Array.isArray(msg.selectableCards) ? msg.selectableCards : [];
    for (let i = 0; i < sel.length; i++) {
      const sc = sel[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      offers.push({ id: 'u:' + i, label: '选择 ' + cardLabel(card), kind: 'card', card, card_id: sc.code });
    }
    const unsel = Array.isArray(msg.unselectableCards) ? msg.unselectableCards : [];
    for (let i = 0; i < unsel.length; i++) {
      const sc = unsel[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      offers.push({ id: 'us:' + i, label: '取消已选 ' + cardLabel(card), kind: 'unselect', card, card_id: sc.code });
    }
    if (msg.finishable) offers.push({ id: 'finish', label: '完成选择', kind: 'finish' });
    if (msg.cancelable) offers.push({ id: 'cancel', label: '取消', kind: 'cancel' });
    return {
      prompt,
      params: { min: msg.min ?? 0, max: msg.max ?? 0, finishable: !!msg.finishable,
                cancelable: !!msg.cancelable, selected: msg.unselectableCount ?? 0 },
      offers,
    };
  }

  if (prompt === 'select_tribute') {
    const cards = Array.isArray(msg.cards) ? msg.cards : [];
    for (let i = 0; i < cards.length; i++) {
      const sc = cards[i];
      const card = makeCard(sc.code, sc.controller, sc.sequence, cardDb, viewPlayer, sc.location);
      offers.push({ id: 't:' + i, label: '解放 ' + cardLabel(card), kind: 'card', card, card_id: sc.code });
    }
    return { prompt, params: { min: msg.min ?? 0, max: msg.max ?? 0, cancelable: !!msg.cancelable }, offers };
  }

  if (prompt === 'announce_number') {
    const numbers = Array.isArray(msg.numbers) ? msg.numbers : [];
    for (let i = 0; i < numbers.length; i++) {
      offers.push({ id: 'n:' + i, label: '宣言数值 ' + numbers[i], kind: 'number' });
    }
    return { prompt, params: { numbers, count: msg.count ?? 0 }, offers };
  }

  if (prompt === 'announce_attrib' || prompt === 'announce_race') {
    const isAttr = prompt === 'announce_attrib';
    const mask = Number(isAttr ? msg.availableAttributes : msg.availableRaces) >>> 0;
    const kind = isAttr ? 'attribute' : 'race';
    for (let b = 0; b < 32; b++) {
      if (mask & (1 << b)) {
        offers.push({ id: (isAttr ? 'attr:' : 'race:') + b, label: (isAttr ? '属性 bit' : '种族 bit') + b, kind });
      }
    }
    return { prompt, params: { available: mask }, offers };
  }

  }

  return null;
}

export class ChoiceEncodingError extends Error {}

/** Map the interpreter's chosen offer ids to an ocgcore response payload. */
export function encodeChoice(msg: any, prompt: string, offers: Offer[], choiceIds: string[]): Uint8Array {
  const ids = choiceIds || [];
  if (prompt === 'select_idle') {
    const id = ids[0];
    if (id === 'battle') return msg.prepareResponse(6);
    if (id === 'end') return msg.prepareResponse(7);
    const [kind, idxStr] = String(id).split(':');
    const type = IDLE_TYPE[kind];
    if (type === undefined) throw new ChoiceEncodingError('unknown idle choice ' + id);
    const idx = parseInt(idxStr, 10);
    return msg.prepareResponse(type, IndexResponse(idx));
  }
  if (prompt === 'select_battle') {
    const id = ids[0];
    if (id === 'mp2') return msg.prepareResponse(2);
    if (id === 'end') return msg.prepareResponse(3);
    const [kind, idxStr] = String(id).split(':');
    const type = BATTLE_TYPE[kind];
    if (type === undefined) throw new ChoiceEncodingError('unknown battle choice ' + id);
    const idx = parseInt(idxStr, 10);
    return msg.prepareResponse(type, IndexResponse(idx));
  }
  if (prompt === 'select_yesno') {
    const id = ids[0];
    if (id !== 'yes' && id !== 'no') throw new ChoiceEncodingError('bad select_yesno choice ' + id);
    return msg.prepareResponse(id === 'yes');
  }
  if (prompt === 'announce_card') {
    const m = /^announce:(\d+)$/.exec(String(ids[0] || ''));
    if (!m) throw new ChoiceEncodingError('bad announce_card choice ' + ids[0]);
    return msg.prepareResponse(parseInt(m[1], 10));
  }
  if (prompt === 'select_card') {
    const indices = ids.map((id) => {
      const m = /^c(\d+)$/.exec(String(id));
      if (!m) throw new ChoiceEncodingError('bad select_card choice ' + id);
      return IndexResponse(parseInt(m[1], 10));
    });
    return msg.prepareResponse(indices);
  }
  if (prompt === 'select_effect_yn') {
    const id = ids[0];
    if (id !== 'yes' && id !== 'no') throw new ChoiceEncodingError('bad effect_yn choice ' + id);
    return msg.prepareResponse(id === 'yes');
  }
  if (prompt === 'select_option') {
    const id = String(ids[0]);
    const value = parseInt(id, 10);
    const options = Array.isArray(msg.options) ? msg.options : [];
    const idx = options.indexOf(value);
    if (idx < 0) throw new ChoiceEncodingError('option value not in message: ' + id);
    return msg.prepareResponse(IndexResponse(idx));
  }
  if (prompt === 'select_position') {
    const m = /^p:(\d+)$/.exec(String(ids[0]));
    if (!m) throw new ChoiceEncodingError('bad position choice ' + ids[0]);
    const positions = positionsFromMask(msg.positions ?? 0);
    const value = positions[parseInt(m[1], 10)];
    if (value === undefined) throw new ChoiceEncodingError('position index out of range ' + ids[0]);
    return msg.prepareResponse(value);
  }
  if (prompt === 'select_place' || prompt === 'select_disfield') {
    const places = typeof msg.getSelectablePlaces === 'function' ? (msg.getSelectablePlaces() || []) : [];
    const chosen = ids.map((id) => {
      const m = /^place:(\d+)$/.exec(String(id));
      if (!m) throw new ChoiceEncodingError('bad place choice ' + id);
      const pl = places[parseInt(m[1], 10)];
      if (!pl) throw new ChoiceEncodingError('place index out of range ' + id);
      return pl;
    });
    return msg.prepareResponse(chosen);
  }
  if (prompt === 'select_unselect_card') {
    const id = String(ids[0]);
    if (id === 'finish' || id === 'cancel') return msg.prepareResponse(null);
    const mu = /^us:(\d+)$/.exec(id);
    if (mu) {
      return msg.prepareResponse(IndexResponse((Number(msg.selectableCount) || 0) + parseInt(mu[1], 10)));
    }
    const m = /^u:(\d+)$/.exec(id);
    if (!m) throw new ChoiceEncodingError('bad select_unselect_card choice ' + id);
    return msg.prepareResponse(IndexResponse(parseInt(m[1], 10)));
  }
  if (prompt === 'select_tribute') {
    const arr = ids.map((id) => {
      const m = /^t:(\d+)$/.exec(String(id));
      if (!m) throw new ChoiceEncodingError('bad select_tribute choice ' + id);
      return IndexResponse(parseInt(m[1], 10));
    });
    return msg.prepareResponse(arr);
  }
  if (prompt === 'announce_number') {
    const m = /^n:(\d+)$/.exec(String(ids[0]));
    if (!m) throw new ChoiceEncodingError('bad announce_number choice ' + ids[0]);
    return msg.prepareResponse(IndexResponse(parseInt(m[1], 10)));
  }
  if (prompt === 'announce_attrib' || prompt === 'announce_race') {
    const re = prompt === 'announce_attrib' ? /^attr:(\d+)$/ : /^race:(\d+)$/;
    const m = re.exec(String(ids[0]));
    if (!m) throw new ChoiceEncodingError('bad ' + prompt + ' choice ' + ids[0]);
    return msg.prepareResponse(1 << parseInt(m[1], 10));
  }
  throw new ChoiceEncodingError('unsupported prompt for choice encoding: ' + prompt);
}
