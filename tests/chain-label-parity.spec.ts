// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import { chainOfferLabel, effectText } from '../src/dryrun/offers';

/** 2027-01-02: runtime/dryrun chain offer label parity (ExternalPilot.TrySelectChain). */
describe('chain offer label runtime parity', () => {
  const code = 91810826;
  const db: any = {
    get: (id: number) => id === code
      ? { id, name: '天杯龙 中龙', desc: '效果一|效果二|效果三' }
      : null,
  };

  test('effectText uses the desc segment (cardId * 16 + offset), not the whole card text', () => {
    expect(effectText(db, code, code * 16 + 1)).toBe('效果二');
    expect(effectText(db, code, code * 16 + 2)).toBe('效果三');
    expect(effectText(db, code, 0)).toBe('');
    expect(effectText(db, code, 221)).toBe('');
    expect(effectText(db, code, code * 16 + 9)).toBe('');
  });

  test('chainOfferLabel carries desc, forced marker and the segmented effect text', () => {
    const card = { known: true, id: code, name: '天杯龙 中龙', seq: 0, controller: 'you' };
    expect(chainOfferLabel(1, card, code * 16 + 1, true, db))
      .toBe('连锁 2: 天杯龙 中龙 [seq 0] desc=' + (code * 16 + 1)
        + ' [强制发动] 效果文本约:效果二');
    expect(chainOfferLabel(0, card, 0, false, db))
      .toBe('连锁 1: 天杯龙 中龙 [seq 0] desc=0');
    expect(chainOfferLabel(0, card, 0, true, db))
      .toBe('连锁 1: 天杯龙 中龙 [seq 0] desc=0 [强制发动]');
  });
});
