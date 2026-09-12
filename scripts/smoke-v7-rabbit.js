const amqp = require('amqplib');
const settings = require('../src/config/settings');
const { RabbitBus } = require('../src/integrations/event-bus');

const waitFor = async (condition, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('RabbitMQ smoke timed out');
};

async function main() {
  if (!settings.runtime.rabbitMqUrl) throw new Error('RABBITMQ_URL is required');
  const connection = await amqp.connect(settings.runtime.rabbitMqUrl);
  const channel = await connection.createConfirmChannel();
  const queue = settings.runtime.identityQueue;
  const retryQueue = `${queue}.retry.30s`;
  const dlq = `${queue}.dlq`;
  await channel.assertExchange(settings.runtime.eventExchange, 'topic', { durable: true });
  await channel.assertExchange(settings.runtime.retryExchange, 'topic', { durable: true });
  await channel.assertExchange(settings.runtime.deadLetterExchange, 'direct', { durable: true });
  await channel.assertQueue(queue, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-dead-letter-exchange': settings.runtime.deadLetterExchange,
      'x-dead-letter-routing-key': `${queue}.dlq`,
    },
  });
  await channel.assertQueue(retryQueue, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-message-ttl': 1000,
      'x-dead-letter-exchange': settings.runtime.eventExchange,
    },
  });
  await channel.assertQueue(dlq, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await channel.bindQueue(queue, settings.runtime.eventExchange, 'identity.account.blocked.v1');
  await channel.bindQueue(retryQueue, settings.runtime.retryExchange, 'identity.#');
  await channel.bindQueue(dlq, settings.runtime.deadLetterExchange, `${queue}.dlq`);
  const sink = await channel.assertQueue('', { exclusive: true, autoDelete: true });
  await channel.bindQueue(sink.queue, settings.runtime.eventExchange, 'prayer.session.#');

  const bus = new RabbitBus();
  const received = [];
  await bus.startIdentityConsumer(async (event) => received.push(event));
  const createdAt = new Date();
  await bus.publish({
    id: '5d9f9314-e022-4dd8-8f03-91599dd59671',
    topic: 'prayer.session.scheduled.v1',
    createdAt,
    payload: {
      version: 1,
      sessionId: 'aa5b2325-6c14-4fec-a6ce-547ecf14a291',
      scheduledAt: createdAt.toISOString(),
    },
  });
  const identityEnvelope = {
    eventId: '2f1ab411-c066-484d-80c0-2727fba38a64',
    eventType: 'identity.account.blocked',
    eventVersion: 1,
    occurredAt: createdAt.toISOString(),
    producer: 'identity',
    correlationId: null,
    causationId: null,
    payload: { userId: '7', authorizationVersion: '3', status: 'BLOCKED' },
  };
  channel.publish(
    settings.runtime.eventExchange,
    'identity.account.blocked.v1',
    Buffer.from(JSON.stringify(identityEnvelope)),
    {
      persistent: true,
      contentType: 'application/json',
      messageId: identityEnvelope.eventId,
    },
  );
  await channel.waitForConfirms();
  await waitFor(() => received.length === 1);

  const poison = {
    ...identityEnvelope,
    eventId: 'e9ef0e94-d13f-4248-997f-791ef7bdd202',
    payload: { token: 'forbidden' },
  };
  channel.publish(settings.runtime.eventExchange, 'identity.account.blocked.v1', Buffer.from(JSON.stringify(poison)), {
    persistent: true,
    contentType: 'application/json',
    messageId: poison.eventId,
  });
  await channel.waitForConfirms();
  await waitFor(async () => (await channel.checkQueue(dlq)).messageCount === 1);

  await bus.close();
  await channel.deleteQueue(sink.queue);
  await channel.close();
  await connection.close();
  process.stdout.write(
    JSON.stringify({ publisherConfirm: true, manualAck: true, identityHandled: true, poisonDlq: true }) + '\n',
  );
}

main().catch((error) => {
  process.stderr.write(`${error.name}: ${error.message}\n`);
  process.exitCode = 1;
});
