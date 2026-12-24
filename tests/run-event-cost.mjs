// Run with `node tests/run-event-cost.mjs`. No service or persistent database required.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../apps/server/src/runs.ts');
const sql = source.match(/this\.#insertEvent \?\?= this\.db\.prepare\(`([^`]+)`\)/)?.[1];
assert.ok(sql, 'production append statement not found');
const schema = read('../migration/accounting/before/001_run_accounting.sql');
const payload = JSON.stringify({ type: 'text_delta', delta: 'x'.repeat(32) });
const bytes = Buffer.byteLength(payload);
function measure(count, incremental) {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY NOT NULL) STRICT; INSERT INTO runs VALUES ('p');
      CREATE TABLE run_events(run_id TEXT NOT NULL REFERENCES runs(id), sequence INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), timestamp INTEGER NOT NULL,
      PRIMARY KEY(run_id,sequence)) STRICT;`);
    if (incremental) db.exec(schema);
    const insert = db.prepare(incremental ? sql : 'INSERT INTO run_events VALUES (?,?,?,?,?)');
    const totals = db.prepare('SELECT coalesce(max(sequence),0) AS sequence,coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM run_events WHERE run_id=?');
    const latencies = [];
    const start = performance.now();
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const t = performance.now();
        if (incremental) insert.run('p', 'text_delta', payload, Date.now(), 'p', 0, bytes);
        else {
          const prior = totals.get('p');
          if (prior.sequence >= 4094 || prior.bytes + bytes > 4000000) throw new Error('event limit');
          insert.run('p', prior.sequence + 1, 'text_delta', payload, Date.now());
        }
        latencies.push(performance.now() - t);
      }
    })();
    const ms = performance.now() - start;
    const result = totals.get('p');
    assert.deepEqual(result, { sequence: count, bytes: count * bytes });
    if (incremental) assert.deepEqual(db.prepare('SELECT sequence,bytes FROM run_event_totals WHERE run_id=?').get('p'), result);
    latencies.sort((a, b) => a - b);
    return { ms: +ms.toFixed(3), p95Microseconds: +(1000 * latencies[Math.ceil(count * .95) - 1]).toFixed(2) };
  } finally { db.close(); }
}
for (const count of [1000, 2000, 4000]) {
  const runs = Array.from({ length: 3 }, () => ({ before: measure(count, false), after: measure(count, true) }));
  console.log(JSON.stringify({ count, bytes, runs }));
}
