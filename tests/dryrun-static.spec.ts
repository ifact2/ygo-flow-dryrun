// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import { classifyOpponentWindow, computeStaticVerdict } from '../src/dryrun/dryrun';

const cardDb: any = { name: (id: number) => (({ 7733560: '时械神 米奇恩', 62279055: '魔法筒', 26077387: '闪刀姬-零衣' } as any)[id] || ('card#' + id)) };

function chainWindow(n: number, forced = false) {
  const chains = Array.from({ length: n }, (_, i) => ({ code: 62279055, desc: i, forced: forced ? 1 : 0 }));
  return classifyOpponentWindow({ chains }, 'select_chain', null, cardDb);
}

test('empty opponent select_chain window -> legal 0', () => {
  const c = chainWindow(0);
  expect(c.legal).toBe(0);
  expect(c.forced).toBe(false);
  expect(c.reason).toContain('no legal chain offer');
});

test('legal opponent chain offer (even a set card) -> non-static, never actual-activation based', () => {
  const c = chainWindow(1);
  expect(c.legal).toBe(1);
  expect(c.cards).toEqual(['魔法筒']);
  expect(c.forced).toBe(false);
});

test('forced chain offer counts as a legal response', () => {
  const c = chainWindow(2, true);
  expect(c.legal).toBe(2);
  expect(c.forced).toBe(true);
});

test('select_effect_yn: yes is legal, no alone is not', () => {
  const yesNo = classifyOpponentWindow({}, 'select_effect_yn',
    { prompt: 'select_effect_yn', offers: [{ id: 'yes', kind: 'yes' }, { id: 'no', kind: 'no' }] }, cardDb);
  expect(yesNo.legal).toBe(1);
  expect(yesNo.cards).toEqual([]);
  const onlyPass = classifyOpponentWindow({}, 'select_option',
    { prompt: 'select_option', offers: [{ id: 'no', kind: 'no' }, { id: 'cancel', kind: 'cancel' }] }, cardDb);
  expect(onlyPass.legal).toBe(0);
});

test('unclassified opponent prompt is conservative non-static', () => {
  const c = classifyOpponentWindow({}, 'select_place', null, cardDb);
  expect(c.legal).toBe(1);
  expect(c.reason).toContain('unclassified');
});

test('computeStaticVerdict: static only when all windows legal 0 and unknown_hand 0', () => {
  const w0 = { window: 1, side: 'opponent' as const, prompt: 'select_chain', legal: 0, cards: [], forced: false, reason: '' };
  expect(computeStaticVerdict([w0], 0)).toEqual({ static_run: true, static_reason: 'all_opponent_windows_legal_0' });
  expect(computeStaticVerdict([w0], 1)).toEqual({ static_run: false, static_reason: 'unknown_hand' });
  expect(computeStaticVerdict([w0, { ...w0, legal: 1 }], 0)).toEqual({ static_run: false, static_reason: 'legal_response_exists' });
  expect(computeStaticVerdict([], 0).static_run).toBe(true);
});