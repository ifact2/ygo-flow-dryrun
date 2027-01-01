// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * 2026-12-31: optimistic-unknown semantics — classify every unknown value the
 * dryrun consumes into:
 *   optimistic      the flow's conclusion genuinely depends on an unknown value
 *                   (an unknown guard that selected a flow path, an announced card
 *                   injected into the opponent deck, a choice/drawn card later
 *                   referenced by a flow op or condition);
 *   deterministic   the engine already fixed the outcome (one legal choice, or
 *                   all legal choices are equivalent, or an engine-resolved draw);
 *   informational   the value is unknown but NO later flow op/condition depends
 *                   on it, so it is not an assumption about the conclusion.
 *
 * Dependency is purely syntactic on the flow document: a value is depended upon
 * when a later flow step selector (card/card_id/name_contains/names/match.*), a
 * later condition (*_names_* / when / require) or a later auto names list
 * references the same card identity.  Later means after the flow node that was
 * executing when the unknown value was consumed (or any node executed later at
 * runtime, which covers loops).
 */

export type AssumptionKind = 'optimistic' | 'deterministic' | 'informational';

export interface PremiseProduct {
  names: string[];
  ids: number[];
  contains: string[];
}

export function emptyProduct(): PremiseProduct {
  return { names: [], ids: [], contains: [] };
}

export function addProductName(p: PremiseProduct, name: unknown): void {
  if (typeof name !== 'string') return;
  const s = name.trim();
  if (s && !p.names.includes(s)) p.names.push(s);
}

export function addProductId(p: PremiseProduct, id: unknown): void {
  const n = Number(id);
  if (Number.isFinite(n) && n > 0 && !p.ids.includes(n)) p.ids.push(n);
}

export function addProductContains(p: PremiseProduct, text: unknown): void {
  if (typeof text !== 'string') return;
  const s = text.trim();
  if (s && s !== 'any' && !p.contains.includes(s)) p.contains.push(s);
}

/** Build a product from offer/card-like objects ({card:{id,name}} or {id,name}). */
export function productFromCards(cards: any[]): PremiseProduct {
  const p = emptyProduct();
  for (const c of cards || []) {
    if (!c || typeof c !== 'object') continue;
    const card = (c as any).card && typeof (c as any).card === 'object' ? (c as any).card : c;
    addProductId(p, (card as any).id ?? (card as any).card_id ?? (c as any).card_id);
    addProductName(p, (card as any).name);
  }
  return p;
}

export interface FlowRef {
  order: number;
  path: string;
  op: string | null;
  field: string;
  key?: string;
  names?: string[];
  ids?: number[];
  contains?: string[];
}

export interface FlowRefIndex {
  refs: FlowRef[];
  orderByPath: Map<string, number>;
  pathByStep: Map<object, string>;
}

const REQUIRE_ORDER = 1000000000;
const AUTO_ORDER = 999999999;
const ROOT_WHEN_ORDER = -100;

function namesOfSpec(spec: unknown): string[] {
  if (Array.isArray(spec)) return spec.filter((x) => typeof x === 'string' && x) as string[];
  if (typeof spec === 'string' && spec) return [spec];
  return [];
}

function pushConditionRefs(refs: FlowRef[], when: any, path: string, op: string | null,
                           order: number, fieldPrefix = 'when'): void {
  if (!when || typeof when !== 'object') return;
  for (const key of Object.keys(when)) {
    if (!/_names_/.test(key)) continue;
    const names = namesOfSpec((when as any)[key]);
    if (names.length) refs.push({ order, path, op, field: fieldPrefix + ':' + key, key, names });
  }
}

function pushSelectorRefs(refs: FlowRef[], step: any, path: string, op: string | null,
                          order: number): void {
  if (!step || typeof step !== 'object') return;
  if (typeof step.card === 'string' && step.card && step.card !== 'any') {
    refs.push({ order, path, op, field: 'card', contains: [step.card] });
  }
  if (step.card_id !== undefined && step.card_id !== null) {
    const n = Number(step.card_id);
    if (Number.isFinite(n)) refs.push({ order, path, op, field: 'card_id', ids: [n] });
  }
  if (Array.isArray(step.name_contains)) {
    const list = step.name_contains.filter((x: any) => typeof x === 'string' && x);
    if (list.length) refs.push({ order, path, op, field: 'name_contains', contains: list });
  }
  if (Array.isArray(step.names)) {
    const list = step.names.filter((x: any) => typeof x === 'string' && x);
    if (list.length) refs.push({ order, path, op, field: 'names', names: list });
    // 2027-01-01: integer entries in names are card_id references.
    const ids = step.names
      .filter((x: any) => typeof x === 'number' && Number.isInteger(x))
      .map((x: any) => Number(x));
    if (ids.length) refs.push({ order, path, op, field: 'names', ids });
  }
}

function pushMatchRefs(refs: FlowRef[], match: any, path: string, order: number): void {
  if (!match || typeof match !== 'object') return;
  pushSelectorRefs(refs, match, path, 'opponent', order);
  pushConditionRefs(refs, match.when, path, 'opponent', order, 'match.when');
}

/** Flatten the flow into ordered reference sites (document order; follow steps
 * follow their host; require/auto are always considered later). */
export function collectFlowRefs(doc: any): FlowRefIndex {
  const refs: FlowRef[] = [];
  const orderByPath = new Map<string, number>();
  const pathByStep = new Map<object, string>();
  let seq = 0;
  const nextOrder = () => { seq += 1; return seq; };
  const walk = (steps: any, prefix: string): void => {
    if (!Array.isArray(steps)) return;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const path = prefix + '[' + i + ']';
      const op = typeof step.op === 'string' ? step.op : null;
      const order = nextOrder();
      orderByPath.set(path, order);
      pathByStep.set(step, path);
      if (op === 'if') {
        pushConditionRefs(refs, step.when, path, op, order);
        walk(step.then, path + '.then');
        walk(step.else, path + '.else');
      } else if (op === 'while' || op === 'repeat') {
        pushConditionRefs(refs, step.when, path, op, order);
        walk(step.steps, path + '.steps');
      } else if (op === 'branch') {
        const cases = Array.isArray(step.cases) ? step.cases : [];
        for (let ci = 0; ci < cases.length; ci++) {
          const c = cases[ci];
          pushConditionRefs(refs, c && c.when, path + '.cases[' + ci + ']', op, order, 'case.when');
          walk(c && c.steps, path + '.cases[' + ci + '].steps');
        }
        walk(step.default, path + '.default');
      } else if (op === 'scope') {
        pushConditionRefs(refs, step.when, path, op, order);
        walk(step.steps, path + '.steps');
      } else if (op === 'normalize') {
        // no card references
      } else if (op === 'opponent') {
        pushMatchRefs(refs, step.match, path, order);
      } else {
        pushConditionRefs(refs, step.when, path, op, order);
        pushSelectorRefs(refs, step, path, op, order);
        if (Array.isArray(step.follow)) walk(step.follow, path + '.follow');
      }
    }
  };
  walk(doc && doc.steps, 'steps');
  // Root when is evaluated before any flow node; require is re-evaluated at
  // every decision (so it can depend on a choice made during resolution).
  pushConditionRefs(refs, doc && doc.when, 'when', null, ROOT_WHEN_ORDER, 'flow.when');
  pushConditionRefs(refs, doc && doc.require, 'require', null, REQUIRE_ORDER, 'flow.require');
  const auto = (doc && doc.auto) || {};
  for (const key of ['select_card', 'select_chain']) {
    const spec = auto[key];
    const list = spec && Array.isArray(spec.names)
      ? spec.names.filter((x: any) => typeof x === 'string' && x) : [];
    if (list.length) refs.push({ order: AUTO_ORDER, path: 'auto.' + key, op: 'auto', field: 'names', names: list });
    const ids = spec && Array.isArray(spec.names)
      ? spec.names.filter((x: any) => typeof x === 'number' && Number.isInteger(x)).map((x: any) => Number(x)) : [];
    if (ids.length) refs.push({ order: AUTO_ORDER, path: 'auto.' + key, op: 'auto', field: 'names', ids });
  }
  return { refs, orderByPath, pathByStep };
}

function refMatches(ref: FlowRef, product: PremiseProduct): boolean {
  if (ref.ids && product.ids.length && ref.ids.some((id) => product.ids.includes(id))) return true;
  if (ref.names && product.names.length) {
    const lower = ref.names.map((n) => n.toLowerCase());
    if (product.names.some((n) => lower.includes(n.toLowerCase()))) return true;
  }
  const subs = [...(ref.contains || []), ...product.contains].map((s) => s.toLowerCase());
  for (const sub of subs) {
    if (product.names.some((n) => {
      const ln = n.toLowerCase();
      return ln.includes(sub) || sub.includes(ln);
    })) return true;
  }
  return false;
}

/** Later reference sites that tie a later flow op/condition to this product. */
export function findDependentRefs(index: FlowRefIndex, anchorOrder: number,
                                 product: PremiseProduct, alsoPaths?: Iterable<string>,
                                 limit = 4): FlowRef[] {
  const also = new Set<string>(alsoPaths || []);
  const out: FlowRef[] = [];
  for (const ref of index.refs) {
    const later = ref.order > anchorOrder || also.has(ref.path);
    if (!later) continue;
    if (!refMatches(ref, product)) continue;
    out.push(ref);
    if (out.length >= limit) break;
  }
  return out;
}

/** True when the engine's prompt leaves no real choice: exactly one legal
 * option, a mandatory selection of every legal candidate, or several legal
 * candidates that are indistinguishable by card identity. */
export function choiceIsForced(prompt: string, params: any, offers: any[], ids: string[]): boolean {
  params = params || {};
  offers = offers || [];
  ids = ids || [];
  if (prompt === 'select_card') {
    const legal = offers.filter((o) => o && o.kind === 'card');
    const mn = Number(params.min ?? 0) || 0;
    const mx = params.max === undefined || params.max === null ? mn : (Number(params.max) || 0);
    if (mx === 0) return true;
    if (mn === 0) return false;
    if (!legal.length) return true;
    if (mn === mx && mn >= legal.length) return true;
    if (mn >= 1 && legal.length <= 1) return true;
    if (mn === mx) {
      const first = legal[0] && legal[0].card ? legal[0].card : (legal[0] || {});
      const key = String((first as any).id ?? (first as any).name ?? '');
      if (key && legal.every((o) => {
        const c = o && o.card ? o.card : (o || {});
        return String((c as any).id ?? (c as any).name ?? '') === key;
      })) return true;
    }
    return false;
  }
  if (prompt === 'select_option' || prompt === 'select_position') {
    const legal = offers.filter((o) => o && (prompt === 'select_option' ? o.kind === 'option' : o.kind === 'position'));
    return legal.length <= 1;
  }
  // select_effect_yn / select_yesno: both yes/no are offered; the script may
  // reject one, which is only known after submitting.  Treat as a real choice.
  return false;
}

/** Diagnostic shape attached to every premise: was the value referenced later,
 * and was it forced by the engine? */
export function dependencyInfo(depended: boolean, via: FlowRef[], forced: boolean,
                               reason: string): Record<string, unknown> {
  return {
    depended: !!depended,
    forced: !!forced,
    reason,
    via: (via || []).map((r) => {
      const o: Record<string, unknown> = { path: r.path, op: r.op, field: r.field };
      if (r.key) o.key = r.key;
      if (r.names && r.names.length) o.names = r.names.slice(0, 6);
      if (r.ids && r.ids.length) o.ids = r.ids.slice(0, 6);
      if (r.contains && r.contains.length) o.contains = r.contains.slice(0, 6);
      return o;
    }),
  };
}
