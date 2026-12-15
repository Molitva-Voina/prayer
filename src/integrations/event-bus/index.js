const amqp = require('amqplib');
const settings = require('../../config/settings');
const { recordDependencyError, recordOperationalMetric } = require('../../middleware/metrics');
const { domainEventTypes } = require('../../services/outbox');
const { rabbitMqConnection } = require('./rabbitmq-connection');

const identityRoutingKeys = [
  'identity.account.created.v1',
  'identity.account.email-verified.v1',
  'identity.account.blocked.v1',
  'identity.account.deleted.v1',
];
const transcriptionRoutingKeys = ['transcriber.transcription.succeeded.v1', 'transcriber.transcription.failed.v1'];
const envelopeKeys = [
  'eventId',
  'eventType',
  'eventVersion',
  'occurredAt',
  'producer',
  'correlationId',
  'causationId',
  'payload',
];

const forbiddenPayloadKey = /(?:token|secret|password|presigned|email|prayerText|description)$|^authorization$/i;

function assertSafe(value, path = 'payload') {
  if (Buffer.isBuffer(value)) throw new Error(`${path} must not contain binary data`);
  if (Array.isArray(value)) return value.forEach((item, index) => assertSafe(item, `${path}.${index}`));
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (forbiddenPayloadKey.test(key)) throw new Error(`${path}.${key} is forbidden in an event`);
    assertSafe(nested, `${path}.${key}`);
  }
}

function eventEnvelope(event) {
  if (!domainEventTypes.has(event.topic)) throw new Error(`Unsupported publish topic: ${event.topic}`);
  const matched = /^(.*)\.v(\d+)$/.exec(event.topic);
  if (!matched) throw new Error('Versioned routing key is required');
  const payload = { ...event.payload };
  delete payload.version;
  assertSafe(payload);
  return {
    eventId: event.id,
    eventType: matched[1],
    eventVersion: Number(matched[2]),
    occurredAt: event.createdAt.toISOString(),
    producer: 'prayer',
    correlationId: event.id,
    causationId: null,
    payload,
  };
}

function validateEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid event envelope');
  if (Object.keys(value).some((key) => !envelopeKeys.includes(key))) throw new Error('Unknown event envelope field');
  if (envelopeKeys.some((key) => !(key in value))) throw new Error('Missing event envelope field');
  if (typeof value.eventId !== 'string' || value.eventId.length > 160) throw new Error('Invalid eventId');
  if (Number.isNaN(new Date(value.occurredAt).valueOf())) throw new Error('Invalid occurredAt');
  if (!value.payload || typeof value.payload !== 'object' || Array.isArray(value.payload))
    throw new Error('Invalid event payload');
  assertSafe(value.payload);
  return value;
}

function validateIdentityEnvelope(value) {
  validateEnvelope(value);
  if (value.producer !== 'identity' || value.eventVersion !== 1)
    throw new Error('Invalid Identity event producer/version');
  const routingKey = `${value.eventType}.v${value.eventVersion}`;
  if (!identityRoutingKeys.includes(routingKey)) throw new Error('Unsupported Identity event type');
  if (!value.payload || !/^[1-9]\d*$/.test(String(value.payload.userId ?? ''))) throw new Error('Invalid userId');
  if (
    ['identity.account.blocked', 'identity.account.deleted'].includes(value.eventType) &&
    !/^[1-9]\d*$/.test(String(value.payload.authorizationVersion ?? ''))
  )
    throw new Error('Invalid authorizationVersion');
  return value;
}

function validateTranscriptionEnvelope(value) {
  validateEnvelope(value);
  if (value.producer !== 'transcriber' || value.eventVersion !== 1)
    throw new Error('Invalid Transcriber event producer/version');
  const routingKey = `${value.eventType}.v${value.eventVersion}`;
  if (!transcriptionRoutingKeys.includes(routingKey)) throw new Error('Unsupported Transcriber event type');
  const allowedPayloadKeys =
    value.eventType === 'transcriber.transcription.succeeded'
      ? ['jobId', 'sessionId', 'transcriptionText']
      : ['jobId', 'sessionId', 'errorCode'];
  if (
    Object.keys(value.payload).some((key) => !allowedPayloadKeys.includes(key)) ||
    allowedPayloadKeys.some((key) => !(key in value.payload))
  )
    throw new Error('Invalid Transcriber event payload fields');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.payload.jobId))
    throw new Error('Invalid transcription jobId');
  if (!/^[1-9]\d*$/.test(String(value.payload.sessionId))) throw new Error('Invalid transcription sessionId');
  if (value.eventType === 'transcriber.transcription.succeeded') {
    if (
      typeof value.payload.transcriptionText !== 'string' ||
      !value.payload.transcriptionText.trim() ||
      value.payload.transcriptionText.length > 500_000
    )
      throw new Error('Invalid transcription text');
  } else if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(value.payload.errorCode)) {
    throw new Error('Invalid transcription error code');
  }
  return value;
}

class RabbitBus {
  constructor() {
    this.connection = null;
    this.publisher = null;
    this.consumer = null;
    this.identityHandler = null;
    this.transcriptionHandler = null;
    this.connecting = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;
    this.returnedMessages = new Set();
  }

  async connect() {
    if (this.connection && this.publisher) return;
    if (this.connecting) return this.connecting;
    if (!settings.runtime.rabbitMqUrl) throw new Error('RABBITMQ_URL is not configured');
    this.connecting = this.open();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async open() {
    const target = rabbitMqConnection(settings.runtime, 'prayer');
    const connection = await amqp.connect(target.url, target.options);
    connection.on('error', () => recordDependencyError('event_bus'));
    connection.on('close', () => {
      this.connection = null;
      this.publisher = null;
      this.consumer = null;
      if (!this.stopped && (this.identityHandler || this.transcriptionHandler)) this.scheduleReconnect();
    });
    const publisher = await connection.createConfirmChannel();
    publisher.on('return', (message) => {
      if (message.properties.messageId) this.returnedMessages.add(message.properties.messageId);
    });
    this.connection = connection;
    this.publisher = publisher;
    this.reconnectAttempts = 0;
    if (this.identityHandler || this.transcriptionHandler) await this.configureConsumer();
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.stopped) return;
    const base = Math.min(
      settings.runtime.eventReconnectMaxMs,
      settings.runtime.eventReconnectMinMs * 2 ** this.reconnectAttempts,
    );
    const delay = Math.floor(base * (0.75 + Math.random() * 0.5));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connect();
      } catch {
        recordDependencyError('event_bus');
        this.scheduleReconnect();
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async publish(event) {
    await this.connect();
    const envelope = eventEnvelope(event);
    const body = Buffer.from(JSON.stringify(envelope));
    if (body.length > settings.runtime.eventMaxBytes) throw new Error('Event exceeds EVENT_MAX_BYTES');
    try {
      this.publisher.publish(settings.runtime.eventExchange, event.topic, body, {
        persistent: true,
        mandatory: event.topic === 'prayer.transcription.requested.v1',
        contentType: 'application/json',
        contentEncoding: 'utf-8',
        messageId: event.id,
        correlationId: envelope.correlationId,
        timestamp: Math.floor(event.createdAt.valueOf() / 1000),
        type: event.topic,
      });
      await this.publisher.waitForConfirms();
      if (this.returnedMessages.delete(event.id)) throw new Error('RabbitMQ returned an unroutable event');
    } catch (error) {
      // The publisher and the HTTP metrics endpoint run in different processes.
      const { prisma } = require('../../api/models');
      await prisma.metricCounter
        .upsert({
          where: { name: 'broker_confirm_failures' },
          create: { name: 'broker_confirm_failures', value: 1n },
          update: { value: { increment: 1n }, updatedAt: new Date() },
        })
        .catch(() => recordDependencyError('database'));
      recordDependencyError('event_bus');
      throw error;
    }
  }

  async startIdentityConsumer(handler) {
    this.identityHandler = handler;
    this.stopped = false;
    await this.connect();
    if (!this.consumer) await this.configureConsumer();
  }

  async startConsumers({ identity, transcription }) {
    this.identityHandler = identity;
    this.transcriptionHandler = transcription;
    this.stopped = false;
    await this.connect();
    if (!this.consumer) await this.configureConsumer();
  }

  async configureConsumer() {
    const channel = await this.connection.createChannel();
    const queue = settings.runtime.identityQueue;
    const retryQueue = `${queue}.retry.30s`;
    const dlq = `${queue}.dlq`;
    await channel.checkQueue(queue);
    await channel.checkQueue(retryQueue);
    await channel.checkQueue(dlq);
    await channel.prefetch(settings.runtime.eventPrefetch);
    await channel.consume(
      queue,
      (message) => {
        this.consume(message).catch(() => {
          recordDependencyError('event_bus');
          this.connection?.close().catch(() => {});
        });
      },
      { noAck: false },
    );
    this.consumer = channel;
  }

  async consume(message) {
    if (!message || !this.consumer) return;
    const messageId = message.properties.messageId ?? '';
    const attempt = (message.properties.headers?.['x-death'] ?? []).reduce(
      (total, item) => total + Number(item.count ?? 0),
      0,
    );
    try {
      if (message.content.length > settings.runtime.eventMaxBytes) throw new Error('Event is too large');
      const parsed = JSON.parse(message.content.toString('utf8'));
      const envelope =
        parsed.producer === 'identity' ? validateIdentityEnvelope(parsed) : validateTranscriptionEnvelope(parsed);
      if (message.properties.contentType !== 'application/json') throw new Error('Invalid event content type');
      if (message.fields.routingKey !== `${envelope.eventType}.v${envelope.eventVersion}`)
        throw new Error('Routing key does not match the envelope');
      if (envelope.producer === 'identity') {
        if (!this.identityHandler) throw new Error('Identity event handler is not configured');
        await this.identityHandler({
          eventId: envelope.eventId,
          type: envelope.eventType.replace(/^identity\./, ''),
          occurredAt: envelope.occurredAt,
          userId: String(envelope.payload.userId),
          version: String(envelope.payload.authorizationVersion ?? envelope.eventVersion),
        });
      } else {
        if (!this.transcriptionHandler) throw new Error('Transcription event handler is not configured');
        const succeeded = envelope.eventType === 'transcriber.transcription.succeeded';
        await this.transcriptionHandler({
          eventId: envelope.eventId,
          type: succeeded ? 'transcription.succeeded' : 'transcription.failed',
          occurredAt: envelope.occurredAt,
          sessionId: envelope.payload.sessionId,
          jobId: envelope.payload.jobId,
          result: succeeded
            ? { transcriptionText: envelope.payload.transcriptionText }
            : { error: envelope.payload.errorCode },
        });
      }
      this.consumer.ack(message);
    } catch (error) {
      const transient = error?.statusCode >= 500 || /^P(?:1|2(?:024|034))/.test(String(error?.code ?? ''));
      if (transient && attempt + 1 < settings.runtime.eventMaxAttempts) {
        this.publisher.publish(settings.runtime.retryExchange, message.fields.routingKey, message.content, {
          persistent: true,
          mandatory: true,
          contentType: 'application/json',
          messageId: message.properties.messageId,
          correlationId: message.properties.correlationId,
          timestamp: message.properties.timestamp,
          headers: message.properties.headers,
        });
        await this.publisher.waitForConfirms();
        if (messageId && this.returnedMessages.delete(messageId)) throw new Error('RabbitMQ returned a retry message');
        recordOperationalMetric('inbox_retries');
      } else {
        recordOperationalMetric('inbox_dlq');
        this.consumer.reject(message, false);
        return;
      }
      this.consumer.ack(message);
    }
  }

  isReady() {
    return Boolean(this.connection && this.publisher && (!settings.runtime.eventConsumerEnabled || this.consumer));
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    await this.consumer?.close().catch(() => {});
    await this.publisher?.close().catch(() => {});
    await this.connection?.close().catch(() => {});
    this.connection = null;
    this.publisher = null;
    this.consumer = null;
  }
}

module.exports = {
  RabbitBus,
  eventBus: new RabbitBus(),
  eventEnvelope,
  validateIdentityEnvelope,
  validateTranscriptionEnvelope,
  identityRoutingKeys,
  transcriptionRoutingKeys,
};
