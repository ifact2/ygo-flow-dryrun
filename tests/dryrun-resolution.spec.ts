// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
import {
  classifyResolution,
  isResolutionContinuationStep,
  RESOLUTION_PROMPTS,
} from '../src/dryrun/resolution';

describe('minimal activation-resolution completeness', () => {
  test('ending at a resolution prompt without unknown info is pending (error)', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_card',
      lastActivate: { step: 1, path: 'steps[0]' }, unknownTypes: [],
    });
    expect(r.pending).toBe(true);
    expect(r.continuation_required).toBe(false);
    expect(r.unknown_introduced).toBe(false);
    expect(r.prompt).toBe('select_card');
    expect(r.activate_step).toBe(1);
    expect(r.activate_path).toBe('steps[0]');
  });

  test('a draw during the pending resolution is a legal unknown cut', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_card',
      lastActivate: { step: 1, path: 'steps[0]' },
      unknownTypes: ['drawn_card_identity', 'drawn_card_identity'],
    });
    expect(r.pending).toBe(true);
    expect(r.unknown_introduced).toBe(true);
    expect(r.continuation_required).toBe(true);
    expect(r.unknown_types).toEqual(['drawn_card_identity']);
  });

  test('an opponent hidden choice during the pending resolution is also unknown', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_option',
      lastActivate: { step: 3, path: 'steps[2]' },
      unknownTypes: ['opponent_unknown_choice'],
    });
    expect(r.continuation_required).toBe(true);
    expect(r.unknown_types).toEqual(['opponent_unknown_choice']);
  });

  test('ending at select_idle means the resolution completed', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_idle',
      lastActivate: { step: 1, path: 'steps[0]' },
      unknownTypes: ['drawn_card_identity'],
    });
    expect(r.pending).toBe(false);
    expect(r.continuation_required).toBe(false);
    expect(r.unknown_types).toEqual([]);
    expect(r.prompt).toBeNull();
  });

  test('duel_end / opponent_decision / interrupted are not pending resolutions', () => {
    for (const status of ['duel_end', 'opponent_decision', 'flow_interrupted']) {
      const r = classifyResolution({
        finalStatus: status, finalPrompt: 'select_card',
        lastActivate: { step: 1, path: 'steps[0]' }, unknownTypes: ['drawn_card_identity'],
      });
      expect(r.pending).toBe(false);
      expect(r.continuation_required).toBe(false);
    }
  });

  test('only resolution prompts count as pending', () => {
    expect(RESOLUTION_PROMPTS).toContain('select_card');
    expect(RESOLUTION_PROMPTS).toContain('select_option');
    expect(RESOLUTION_PROMPTS).not.toContain('select_idle');
    expect(RESOLUTION_PROMPTS).not.toContain('select_battle');
  });

  test('follow steps / resolution ops continue the open activation; new actions close it', () => {
    expect(isResolutionContinuationStep('option', 'steps[0].follow[0]')).toBe(true);
    expect(isResolutionContinuationStep('select_card', 'steps[0].follow[1]')).toBe(true);
    expect(isResolutionContinuationStep('announce', 'steps[0].follow[0]')).toBe(true);
    expect(isResolutionContinuationStep('summon', 'steps[1]')).toBe(false);
    expect(isResolutionContinuationStep('set_spell', 'steps[2]')).toBe(false);
    expect(isResolutionContinuationStep('end', 'steps[3]')).toBe(false);
  });

  test('a summon action carries its own op and is pending at a resolution prompt', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_effect_yn',
      lastAction: { step: 2, path: 'steps[1]', op: 'summon' }, unknownTypes: [],
    });
    expect(r.pending).toBe(true);
    expect(r.action_op).toBe('summon');
    expect(r.action_step).toBe(2);
    expect(r.action_path).toBe('steps[1]');
    expect(r.activate_step).toBe(2);
    expect(r.continuation_required).toBe(false);
  });

  test('a summon resolution that drew a card is a legal unknown cut', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_card',
      lastAction: { step: 1, path: 'steps[0]', op: 'summon' },
      unknownTypes: ['drawn_card_identity'],
    });
    expect(r.pending).toBe(true);
    expect(r.action_op).toBe('summon');
    expect(r.unknown_introduced).toBe(true);
    expect(r.continuation_required).toBe(true);
  });

  test('a summon whose trigger settles back to select_idle completes', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_idle',
      lastAction: { step: 1, path: 'steps[0]', op: 'spsummon' }, unknownTypes: [],
    });
    expect(r.pending).toBe(false);
    expect(r.continuation_required).toBe(false);
    expect(r.action_op).toBe('spsummon');
  });


  // ---- 2026-12-31 per-action tracking (multi-action flows) --------------
  test('per-action: action 1 settled, action 2 pending at select_effect_yn is incomplete at action 2', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_effect_yn',
      actions: [
        { ordinal: 1, op: 'activate', step: 1, path: 'steps[0]', settled: true, settle_prompt: 'select_idle', unknown_types: [] },
        { ordinal: 2, op: 'summon', step: 2, path: 'steps[1]', settled: false, unknown_types: [] },
      ],
    });
    expect(r.pending).toBe(true);
    expect(r.continuation_required).toBe(false);
    expect(r.unknown_introduced).toBe(false);
    expect(r.action_op).toBe('summon');
    expect(r.action_step).toBe(2);
    expect(r.action_path).toBe('steps[1]');
    expect(r.prompt).toBe('select_effect_yn');
    expect(r.actions).toHaveLength(2);
    expect(r.actions[0].pending).toBe(false);
    expect(r.actions[0].settled).toBe(true);
    expect(r.actions[1].pending).toBe(true);
    expect(r.actions[1].prompt).toBe('select_effect_yn');
    expect(r.incomplete_actions.map((a) => a.ordinal)).toEqual([2]);
    expect(r.unknown_actions).toEqual([]);
  });

  test('per-action: an unknown cut names the action that introduced the unknown', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_card',
      actions: [
        { ordinal: 1, op: 'activate', step: 1, path: 'steps[0]', settled: true, settle_prompt: 'select_idle', unknown_types: [] },
        { ordinal: 2, op: 'activate', step: 2, path: 'steps[1]', settled: false, unknown_types: ['drawn_card_identity'] },
      ],
    });
    expect(r.pending).toBe(true);
    expect(r.continuation_required).toBe(true);
    expect(r.unknown_introduced).toBe(true);
    expect(r.unknown_types).toEqual(['drawn_card_identity']);
    expect(r.incomplete_actions).toEqual([]);
    expect(r.unknown_actions).toHaveLength(1);
    expect(r.unknown_actions[0].ordinal).toBe(2);
    expect(r.unknown_actions[0].action_op).toBe('activate');
    expect(r.unknown_actions[0].prompt).toBe('select_card');
    expect(r.action_step).toBe(2);
  });

  test('per-action: all actions settled at select_idle completes', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_idle',
      actions: [
        { ordinal: 1, op: 'summon', step: 1, path: 'steps[0]', settled: true, settle_prompt: 'select_idle', unknown_types: [] },
        { ordinal: 2, op: 'summon', step: 2, path: 'steps[1]', settled: true, settle_prompt: 'select_idle', unknown_types: [] },
      ],
    });
    expect(r.pending).toBe(false);
    expect(r.continuation_required).toBe(false);
  });

  test('per-action: select_place is an in-action prompt (pending without unknown)', () => {
    expect(RESOLUTION_PROMPTS).toContain('select_place');
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_place',
      actions: [
        { ordinal: 1, op: 'summon', step: 1, path: 'steps[0]', settled: false, unknown_types: [] },
      ],
    });
    expect(r.pending).toBe(true);
    expect(r.prompt).toBe('select_place');
    expect(r.incomplete_actions.map((a) => a.ordinal)).toEqual([1]);
  });

  test('per-action: unsettled action at select_idle is still pending (records are authoritative)', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_idle',
      actions: [
        { ordinal: 1, op: 'summon', step: 1, path: 'steps[0]', settled: false, unknown_types: [] },
      ],
    });
    expect(r.pending).toBe(true);
    expect(r.incomplete_actions).toHaveLength(1);
  });

  test('per-action: a settled action that introduced unknown info is not a cut', () => {
    const r = classifyResolution({
      finalStatus: 'flow_completed', finalPrompt: 'select_idle',
      actions: [
        { ordinal: 1, op: 'activate', step: 1, path: 'steps[0]', settled: true, settle_prompt: 'select_idle', unknown_types: ['drawn_card_identity'] },
      ],
    });
    expect(r.pending).toBe(false);
    expect(r.unknown_introduced).toBe(false);
    expect(r.continuation_required).toBe(false);
  });
});
