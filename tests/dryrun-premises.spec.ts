// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import {
  addProductId,
  addProductName,
  choiceIsForced,
  collectFlowRefs,
  dependencyInfo,
  emptyProduct,
  findDependentRefs,
} from '../src/dryrun/premises';

function ashProduct() {
  const p = emptyProduct();
  addProductId(p, 14558127);
  addProductName(p, '灰流丽');
  return p;
}

describe('optimistic-unknown premise classification', () => {
  test('a later flow op referencing the announced card is a dependency', () => {
    const flow = {
      schema: 'ygo-flow/1',
      steps: [
        { op: 'activate', card_id: 39238953, follow: [{ op: 'announce', card_id: 14558127 }] },
        { op: 'summon', card_id: 14558127 },
      ],
    };
    const idx = collectFlowRefs(flow);
    const anchor = idx.orderByPath.get('steps[0].follow[0]')!;
    const hits = findDependentRefs(idx, anchor, ashProduct());
    expect(hits.map((h) => h.path)).toEqual(['steps[1]']);
    expect(hits[0].field).toBe('card_id');
    expect(hits[0].ids).toEqual([14558127]);
  });

  test('no later op referencing the card => no dependency (informational)', () => {
    const flow = {
      schema: 'ygo-flow/1',
      steps: [
        { op: 'activate', card_id: 39238953, follow: [{ op: 'announce', card_id: 14558127 }] },
      ],
    };
    const idx = collectFlowRefs(flow);
    const anchor = idx.orderByPath.get('steps[0].follow[0]')!;
    expect(findDependentRefs(idx, anchor, ashProduct())).toEqual([]);
  });

  test('a later condition on the card name is a dependency', () => {
    const flow = {
      schema: 'ygo-flow/1',
      steps: [
        { op: 'activate', card_id: 1, follow: [{ op: 'announce', card_id: 2 }] },
        { op: 'summon', card_id: 3, when: { you_hand_names_any: ['灰流丽'] } },
      ],
    };
    const idx = collectFlowRefs(flow);
    const anchor = idx.orderByPath.get('steps[0].follow[0]')!;
    const hits = findDependentRefs(idx, anchor, ashProduct());
    expect(hits.length).toBe(1);
    expect(hits[0].field).toBe('when:you_hand_names_any');
    expect(hits[0].names).toEqual(['灰流丽']);
  });

  test('root require and auto names are considered later references', () => {
    const flow = {
      schema: 'ygo-flow/1',
      require: { you_gy_names_any: ['灰流丽'] },
      auto: { select_card: { names: ['灰流丽'] } },
      steps: [{ op: 'activate', card_id: 1 }],
    };
    const idx = collectFlowRefs(flow);
    const anchor = idx.orderByPath.get('steps[0]')!;
    const fields = findDependentRefs(idx, anchor, ashProduct()).map((h) => h.field);
    expect(fields).toContain('flow.require:you_gy_names_any');
    expect(fields).toContain('names');
  });

  test('choiceIsForced: one legal card, mandatory-all, equivalent cards, options', () => {
    const c0 = { kind: 'card', card: { id: 14558127, name: '灰流丽' } };
    const c1 = { kind: 'card', card: { id: 26077387, name: '闪刀姬-零衣' } };
    expect(choiceIsForced('select_card', { min: 1, max: 1 }, [c0], ['c0'])).toBe(true);
    expect(choiceIsForced('select_card', { min: 1, max: 1 }, [c0, c1], ['c0'])).toBe(false);
    expect(choiceIsForced('select_card', { min: 2, max: 2 }, [c0, c1], ['c0', 'c1'])).toBe(true);
    expect(choiceIsForced('select_card', { min: 0, max: 0 }, [c0, c1], [])).toBe(true);
    expect(choiceIsForced('select_card', { min: 0, max: 1 }, [c0], [])).toBe(false);
    const same1 = { kind: 'card', card: { id: 14558127, name: '灰流丽' } };
    const same2 = { kind: 'card', card: { id: 14558127, name: '灰流丽' } };
    expect(choiceIsForced('select_card', { min: 1, max: 1 }, [same1, same2], ['c0'])).toBe(true);
    expect(choiceIsForced('select_option', { option_ids: [1] }, [{ kind: 'option', id: '1' }], ['1'])).toBe(true);
    expect(choiceIsForced('select_option', { option_ids: [1, 2] }, [{ kind: 'option', id: '1' }, { kind: 'option', id: '2' }], ['1'])).toBe(false);
    expect(choiceIsForced('select_yesno', {}, [{ id: 'yes', kind: 'yes' }, { id: 'no', kind: 'no' }], ['yes'])).toBe(false);
  });

  test('dependencyInfo records the via refs and forced flag', () => {
    const idx = collectFlowRefs({ steps: [{ op: 'activate', card_id: 14558127 }] });
    const hits = findDependentRefs(idx, -1, ashProduct());
    const dep = dependencyInfo(true, hits, false, 'referenced later') as any;
    expect(dep.depended).toBe(true);
    expect(dep.forced).toBe(false);
    expect(dep.via[0].path).toBe('steps[0]');
    expect(dep.via[0].field).toBe('card_id');
  });
});
