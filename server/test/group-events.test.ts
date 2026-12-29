import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Response } from 'express';
import { notifyGroupDeleted, notifyMembershipEnded, openGroupEvents } from '../src/realtime/group-events.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

// A reader that stopped reading: its stream has ended, but cannot close until
// the queued bytes are read.
async function endedStream(groupId: string) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const reader = connect((server.address() as AddressInfo).port, '127.0.0.1');
  reader.pause();
  reader.write('GET / HTTP/1.1\r\nHost: test\r\n\r\n');
  const [, response] = await once(server, 'request') as [unknown, ServerResponse];
  const errors: unknown[] = [];
  response.on('error', error => errors.push(error));
  openGroupEvents(groupId, 'member', response as Response, Date.now() + 30_000);
  response.write(`: ${'x'.repeat(32 * 1024 * 1024)}\n\n`);
  notifyMembershipEnded(groupId, 'member', 'Costco', true);
  for (let i = 0; i < 10; i++) await turn();
  assert.equal(response.writableEnded, true);
  assert.equal(response.closed, false, 'The slow reader keeps the ended stream open');
  return { errors, async close() {
    reader.destroy();
    // A failed write has already closed the response.
    if (!response.closed) await once(response, 'close');
    server.close();
  } };
}

test('final events skip a stream that already ended but has not closed', async () => {
  const ended = await endedStream('group');
  try {
    notifyGroupDeleted('group', 'Costco');
    notifyMembershipEnded('group', 'member', 'Costco', true);
    await turn();
    assert.deepEqual(ended.errors, []);
  } finally { await ended.close(); }
});
