// Works out what follows from a board off the page's own thread. See derive.ts.
import { type DeriveJob, type DeriveReply, Deriver } from './deriveJob';

const deriver = new Deriver();
const reply = (m: DeriveReply): void => (globalThis as unknown as { postMessage(m: DeriveReply): void }).postMessage(m);

globalThis.onmessage = (e: MessageEvent<DeriveJob>) => reply(deriver.answer(e.data));
