import { createHash, randomBytes } from 'node:crypto';
import { createHost } from '../kernel/host.mjs';

// Test callers stand in for Go at the worker IPC boundary. Real wire evidence
// (including numeric lexemes) is exercised by the Go and CPA suites.
export function witness(format, body, count) {
 const { [format === 'openai-response' ? 'input' : 'messages']: history, stream, ...controls } = body;
 const items = Array.isArray(history) ? history : [history];
 return createHash('sha256').update(JSON.stringify([format, controls, items.slice(0, count)])).digest('hex');
}

export function createCaller(dir) {
 const host = createHost(dir), turns = new Map();
 const boundary = session => host({ op: 'boundary', session });
 async function dispatch(request) {
  const { op, session, format, body } = request;
  if (op === 'prepare' && !Object.hasOwn(request, 'proof') && !Object.hasOwn(request, 'revision')) {
   const saved = await boundary(session);
   const items = format === 'openai-response' ? body.input : body.messages;
   const count = Array.isArray(items) ? items.length : 1;
   const turn = randomBytes(16).toString('hex');
   const proof = { version: 1, count, prefix: witness(format, body, saved.count), full: witness(format, body, count), base: saved.revision, turn };
   const result = await host({ ...request, proof });
   if (result.untrackedReplay) turns.delete(session); else turns.set(session, turn);
   return result;
  }
  if ((op === 'tool' || op === 'overflow') && !Object.hasOwn(request, 'revision')) return host({ ...request, revision: turns.get(session) });
  return host(request);
 }
 return Object.assign(dispatch, { boundary, raw: host, revision: session => turns.get(session) });
}
