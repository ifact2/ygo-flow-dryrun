// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Capture the process-level listeners an Emscripten WASM instance registers while
 * it is being created, so the caller can remove exactly those after disposing it.
 *
 * The Emscripten module registers process.on('uncaughtException'/'unhandledRejection')
 * closures per WASM instance and never removes them. Those closures retain the
 * whole ~16.7MB module, so every /dryrun that does not undo them leaks memory.
 * Capture and remove just the listeners added while creating one module.
 *
 * m45: captureProcessOn() patches process.on/addListener globally for its capture
 * window.  Two overlapping windows would chain wrappers (wrapper2 -> wrapper1) and
 * then restore the wrong function on stop(), leaving a stale wrapper installed
 * forever: listeners recorded by it land in an array nobody removes.  Callers must
 * therefore create instances through withProcessOnCapture(), which serializes the
 * capture windows across concurrent requests.
 */
export interface ProcessOnCapture {
  listeners: Array<[string, any]>;
  stop: () => void;
}

export function captureProcessOn(): ProcessOnCapture {
  const listeners: Array<[string, any]> = [];
  const proc: any = process;
  const origOn = proc.on;
  const origAdd = proc.addListener;
  const wrapper = function (ev: string, fn: any) {
    if (ev === 'uncaughtException' || ev === 'unhandledRejection') listeners.push([ev, fn]);
    return origOn.call(proc, ev, fn);
  };
  proc.on = wrapper;
  proc.addListener = wrapper;
  let stopped = false;
  return {
    listeners,
    stop: () => {
      if (stopped) return;
      stopped = true;
      proc.on = origOn;
      proc.addListener = origAdd;
    },
  };
}

export function removeCapturedOn(listeners: Array<[string, any]>): void {
  for (const [ev, fn] of listeners) {
    try { process.removeListener(ev as any, fn as any); } catch { /* ignore */ }
  }
}

// m45: promise-chain async mutex.  Module creation is async, so capture windows
// can overlap between requests when the server admits more than one at a time.
let captureWindow: Promise<void> = Promise.resolve();

/** Run `fn` (creates one Emscripten instance) while recording the process
 * listeners it adds.  The capture window is serialized with other callers. */
export async function withProcessOnCapture<T>(
  fn: () => Promise<T>,
  listenersOut?: Array<[string, any]>,
): Promise<T> {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const prev = captureWindow;
  captureWindow = prev.then(() => gate);
  await prev;
  const cap = captureProcessOn();
  try {
    return await fn();
  } finally {
    if (listenersOut) for (const l of cap.listeners) listenersOut.push(l);
    cap.stop();
    if (release) release();
  }
}
