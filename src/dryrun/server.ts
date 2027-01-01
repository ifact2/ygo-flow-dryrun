// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 YgoPlayer contributors
/**
 * Stateless HTTP sidecar for ygo-core-dryrun.
 *
 *   GET  /healthz  -> {ok:true, ...}
 *   POST /dryrun   -> DryrunResult (see src/dryrun/types.ts)
 *
 * Auth: when a token is configured, require header x-core-dryrun-token (or
 * Authorization: Bearer <token>). The service is meant for the compose network
 * only; it is not meant to be published to the LAN.
 */
import * as http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createDryrunRuntime, type DryrunRuntime } from './runtime';
import { decodeFlowArg, runDryrun } from './dryrun';
import { runCounterfactual } from './selfplay';
import type { CounterfactualRequest, DryrunInput } from './types';

export interface DryrunServerConfig {
  host?: string;
  port: number;
  token?: string;
  cardsPath: string;
  scriptDir: string;
  maxBodyBytes?: number;
  maxConcurrent?: number;
  /** m45: how many waiters may queue for a slot (0 = reject as soon as busy). */
  maxQueue?: number;
  verbose?: boolean;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function tokenOk(req: http.IncomingMessage, token: string): boolean {
  const h = req.headers['x-core-dryrun-token'];
  let supplied = Array.isArray(h) ? h[0] : h;
  if (!supplied) {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      supplied = auth.slice(7).trim();
    }
  }
  if (!supplied) return false;
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(a, b); } catch { return false; }
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('payload too large'), { status: 413, code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function b64ToBytes(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !s) return null;
  const clean = s.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/\-_]+={0,2}$/.test(clean)) return null;
  const normalized = clean.replace(/-/g, '+').replace(/_/g, '/');
  const buf = Buffer.from(normalized, 'base64');
  if (!buf.length) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export interface DryrunServer {
  server: http.Server;
  runtime: DryrunRuntime;
  port: number;
  close: () => Promise<void>;
}

export async function startDryrunServer(cfg: DryrunServerConfig): Promise<DryrunServer> {
  const runtime = await createDryrunRuntime({ cardsPath: cfg.cardsPath, scriptDir: cfg.scriptDir });
  const maxBody = cfg.maxBodyBytes ?? 128 * 1024 * 1024;
  const maxConcurrent = Math.max(1, Math.floor(Number(cfg.maxConcurrent)) || 1);
  const maxQueue = Number.isFinite(Number(cfg.maxQueue))
    ? Math.max(0, Math.floor(Number(cfg.maxQueue)))
    : 8;
  let inFlight = 0;
  const waiters: Array<() => void> = [];
  // m45: the old gate incremented inFlight again on every handoff (and release
  // did not decrement when a waiter existed), so inFlight never returned to 0
  // after the first concurrent burst.  Every later request then suspended in
  // acquire() forever while its handler retained the 22MB raw body + 16.8MB
  // snapshot -> the sidecar hung and its memory climbed to OOM.  A handoff now
  // transfers the slot (inFlight unchanged); release decrements only when the
  // queue is empty.  Waiters are capped (backpressure: 503 instead of unbounded
  // queue memory growth).
  const acquire = (): Promise<boolean> => {
    if (inFlight < maxConcurrent) { inFlight += 1; return Promise.resolve(true); }
    if (waiters.length >= maxQueue) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => { waiters.push(() => resolve(true)); });
  };
  const release = () => {
    const next = waiters.shift();
    if (next) next(); else inFlight -= 1;
  };
  const saturated = (): boolean => inFlight >= maxConcurrent && waiters.length >= maxQueue;
  const sendBusy = (res: http.ServerResponse): void => {
    try { res.setHeader('retry-after', '1'); } catch { /* ignore */ }
    sendJson(res, 503, { ok: false, error: { code: 'busy', message: 'dryrun queue is full; retry later' } });
  };
  const startedAt = Date.now();
  const token = (cfg.token || '').trim();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        sendJson(res, 200, {
          ok: true, service: 'ygo-core-dryrun', version: '1.0.0',
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          auth_required: !!token, max_body_bytes: maxBody,
          max_concurrent: maxConcurrent, max_queue: maxQueue, queued: waiters.length,
        });
        return;
      }
      if (url.pathname !== '/dryrun') {
        if (url.pathname === '/counterfactual') {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'use POST /counterfactual' } });
            return;
          }
          if (token && !tokenOk(req, token)) {
            sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing/invalid x-core-dryrun-token' } });
            return;
          }
          if (saturated()) { req.resume(); sendBusy(res); return; }
          let rawC: Buffer;
          try {
            rawC = await readBody(req, maxBody);
          } catch (e: any) {
            sendJson(res, e.status || 400, { ok: false, error: { code: e.code || 'bad_request', message: e.message } });
            return;
          }
          let bodyC: any;
          try { bodyC = JSON.parse(rawC.toString('utf8')); } catch {
            sendJson(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
            return;
          }
          const cfReq = bodyC as CounterfactualRequest;
          // m45: drop the raw buffer / parsed base64 strings before queueing.
          rawC = Buffer.alloc(0);
          bodyC = null;
          if (!(await acquire())) { sendBusy(res); return; }
          let resultC: any;
          try {
            resultC = await runCounterfactual(cfReq, runtime);
          } finally {
            release();
          }
          // A counterfactual run replays a full duel and restores a 16.7MB
          // snapshot.  Drop the big request buffers and collect promptly with
          // --expose-gc so repeated branches stay inside the 384MB sidecar.
          try { rawC = Buffer.alloc(0); bodyC = null; } catch { /* ignore */ }
          if (typeof (global as any).gc === 'function') {
            try { (global as any).gc(); } catch { /* ignore */ }
          }
          if (cfg.verbose) {
            // eslint-disable-next-line no-console
            console.log(JSON.stringify({ t: new Date().toISOString(), counterfactual: true, ok: resultC.ok, termination: resultC.branch?.termination, decisions: resultC.branch?.decisions }));
          }
          sendJson(res, 200, resultC);
          return;
        }
        sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown path' } });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'use POST /dryrun' } });
        return;
      }
      if (token && !tokenOk(req, token)) {
        sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing/invalid x-core-dryrun-token' } });
        return;
      }
      if (saturated()) { req.resume(); sendBusy(res); return; }

      let raw: Buffer;
      try {
        raw = await readBody(req, maxBody);
      } catch (e: any) {
        sendJson(res, e.status || 400, { ok: false, error: { code: e.code || 'bad_request', message: e.message } });
        return;
      }
      let body: any;
      try { body = JSON.parse(raw.toString('utf8')); } catch {
        sendJson(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
        return;
      }
      const snapshot = b64ToBytes(body.snapshot_b64);
      const pending = b64ToBytes(body.pending_message_b64);
      if (!snapshot) {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'snapshot_b64 is required (standard base64)' } });
        return;
      }
      if (!pending) {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'pending_message_b64 is required (serialized YGOProMsgResponseBase payload)' } });
        return;
      }
      const flowArg = body.flow !== undefined ? body.flow : (body.flow_steps !== undefined ? { schema: body.schema || 'ygo-flow/1', id: body.flow_id || 'flow', steps: body.flow_steps, when: body.flow_when, require: body.flow_require, auto: body.flow_auto, deck: body.deck || 'unknown' } : undefined);
      const decoded = decodeFlowArg(flowArg);
      if (!decoded.flow) {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: (decoded.errors || ['flow is required']).join('; ') } });
        return;
      }
      const dc = body.duel_context && typeof body.duel_context === 'object' ? body.duel_context : {};
      const viewPlayer = dc.view_player !== undefined ? dc.view_player : body.view_player;
      const context = { ...dc, view_player: viewPlayer };
      if (viewPlayer !== 0 && viewPlayer !== 1) {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'duel_context.view_player must be 0 or 1' } });
        return;
      }
      const input: DryrunInput = {
        snapshot, pending_message: pending, flow: decoded.flow,
        context, hypotheses: Array.isArray(body.hypotheses) ? body.hypotheses : [],
        options: body.options && typeof body.options === 'object' ? body.options : {},
      };

      // m45: drop the raw request buffer + parsed base64 strings before possibly
      // waiting in the gate queue (the decoded snapshot stays in `input`).
      raw = Buffer.alloc(0);
      body = null;
      if (!(await acquire())) { sendBusy(res); return; }
      let result: any;
      try {
        result = await runDryrun(input, runtime);
      } finally {
        release();
      }
      if (cfg.verbose) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ t: new Date().toISOString(), dryrun: true, ok: result.ok, latency_ms: result.latency_ms, snapshot_bytes: snapshot.length, status: result.baseline.status }));
      }
      sendJson(res, 200, result);
    } catch (e: any) {
      try {
        sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: (e && e.message ? e.message : String(e)).slice(0, 500) } });
      } catch { /* ignore */ }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host || '0.0.0.0', () => resolve());
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : cfg.port;
  return {
    server, runtime, port,
    close: () => new Promise<void>((resolve) => {
      try { runtime.close(); } catch {}
      server.close(() => resolve());
    }),
  };
}
