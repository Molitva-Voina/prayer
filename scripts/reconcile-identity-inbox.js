const fs = require('node:fs');
const { prisma } = require('../src/api/models');
const { callbackService } = require('../src/services/callback-service');
const { sha256, stableJson } = require('../src/utils/crypto');

async function reconcile(input) {
  const events = input
    .trim()
    .split(/\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (events.length > 50) throw new Error('Batch exceeds 50 events');
  const pending = [];
  let processed = 0;
  let unmatched = 0;
  for (const { eventId, type } of events) {
    if (!/^[0-9a-f-]{36}$/i.test(eventId) || !['account.created', 'account.email-verified'].includes(type))
      throw new Error('Invalid reconciliation input');
    const row = await prisma.inboxEvent.findUnique({ where: { source_eventId: { source: 'identity', eventId } } });
    if (!row || row.type !== type || row.eventVersion !== 1n) {
      unmatched++;
      continue;
    }
    const body = { eventId, type, occurredAt: row.occurredAt.toISOString(), userId: row.entityId, version: '1' };
    if (sha256(stableJson(body)) !== row.payloadHash) {
      unmatched++;
      continue;
    }
    if (row.state === 'processed') processed++;
    else if (row.state === 'processing') pending.push(body);
    else unmatched++;
  }
  for (const body of pending) await callbackService.identity(body);
  console.log(`Matched and processed: ${pending.length}; previously processed: ${processed}; unmatched: ${unmatched}`);
  if (unmatched) process.exitCode = 1;
}

reconcile(fs.readFileSync(0, 'utf8'))
  .catch(() => {
    console.error('Identity inbox reconciliation did not complete');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
