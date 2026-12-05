// tests/be/helpers/mem-stream.ts — THE in-memory Redis Streams seam
// (controller ruling: one seam, reused). Extracted from Task 5's
// tests/be/05-ingest.test.ts and extended with XREAD for Task 8's relay
// tests: same contract as the production client — capped append (§9 MAXLEN)
// and resume-by-stream-id reads (§3 stage 6). `$` resolves to live-from-now
// (nothing already stored replays); the hermetic seam never blocks, so an
// empty XREAD returns [] immediately where production would hold the
// connection for `blockMs`. Entries stay addressable for assertions.
import type { StreamClient, StreamEntry } from "../../../services/ingest/pipeline.ts";

export type MemStream = StreamClient & {
  entries(stream: string): StreamEntry[];
};

export function memStream(): MemStream {
  const streams = new Map<string, StreamEntry[]>();
  let seq = 0;
  const after = (a: string, b: string) => {
    // Numeric-aware stream-id order ("10-0" sorts after "9-0"); equal ids
    // never replay (XREAD resume is strictly-greater).
    const [ams, aseq] = a.split("-").map(Number);
    const [bms, bseq] = b.split("-").map(Number);
    return ams !== bms ? ams - bms : (aseq ?? 0) - (bseq ?? 0);
  };
  const client: MemStream = {
    async xadd(stream, fields, opts) {
      const list = streams.get(stream) ?? [];
      if (opts?.maxlen && list.length >= opts.maxlen) list.shift();
      const id = `${++seq}-0`;
      list.push({ id, fields });
      streams.set(stream, list);
      return id;
    },
    async xread(reqs) {
      const out: StreamEntry[] = [];
      for (const req of reqs) {
        if (req.id === "$") continue; // live-from-now: no blocking, no replay
        const list = streams.get(req.key) ?? [];
        for (const entry of list) if (after(entry.id, req.id) > 0) out.push(entry);
      }
      return out;
    },
    entries(stream) {
      return streams.get(stream) ?? [];
    },
    async lastId(stream) {
      const list = streams.get(stream) ?? [];
      return list.length > 0 ? list[list.length - 1].id : "0-0";
    },
  };
  return client;
}
