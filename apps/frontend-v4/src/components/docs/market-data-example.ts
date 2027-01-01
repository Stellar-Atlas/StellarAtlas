export const marketDataExample = `import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const response = await fetch(
  'https://api.stellaratlas.io/v1/markets/offers/snapshot',
  { headers: { 'Accept-Encoding': 'gzip' } }
);
if (!response.ok) throw new Error('Snapshot HTTP ' + response.status);

const offers = new Map(), pools = new Map();
let header, footer;
for await (const line of createInterface({
  input: Readable.fromWeb(response.body), crlfDelay: Infinity
})) {
  const row = JSON.parse(line);
  assert(!footer, 'Unexpected row after end');
  if (!header) {
    assert.equal(row.type, 'snapshot');
    header = row;
  } else if (row.type === 'end') {
    footer = row;
  } else {
    assert(row.type === 'offer' || row.type === 'pool');
    const table = row.type === 'offer' ? offers : pools;
    assert(!table.has(row.id), 'Duplicate ID');
    table.set(row.id, row.value);
  }
}
assert(header && footer, 'Incomplete snapshot');
assert.deepEqual(footer, { ...header, type: 'end' });
assert.equal(offers.size, header.offers);
assert.equal(pools.size, header.pools);
let cursor = { sequence: header.sequence, hash: header.hash };

function apply(table, changes) {
  for (const { id, before, after } of changes) {
    assert.deepEqual(table.get(id) ?? null, before);
    if (after === null) table.delete(id);
    else table.set(id, after);
  }
}

const ws = new WebSocket(
  'wss://api.stellaratlas.io/v1/stream/markets', 'atlas.market.v1'
);
ws.onopen = () => ws.send(JSON.stringify({
  type: 'subscribe', channel: 'market', after: cursor
}));
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.method === 'ledgerTip' || msg.method === 'simulationReady') return;
  if (msg.type === 'gap') throw new Error('Gap: download a fresh snapshot');
  assert.equal(msg.type, 'market');
  assert.equal(msg.sequence, cursor.sequence + 1);
  assert.equal(msg.previousHash, cursor.hash);
  apply(offers, msg.offers);
  apply(pools, msg.pools);
  cursor = { sequence: msg.sequence, hash: msg.hash };
  console.log(msg.replay ? 'Replay' : 'Live', cursor.sequence, offers.size, pools.size);
  if (!msg.replay) ws.close();
};`;
