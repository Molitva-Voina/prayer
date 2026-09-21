const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');
const { openMediaCredentials, sealMediaCredentials } = require('./credentials');

const asUnixSeconds = (value, name) => {
  const timestamp = value instanceof Date ? value.valueOf() : new Date(value).valueOf();
  if (!Number.isFinite(timestamp)) throw new TypeError(`${name} must be a valid date`);
  return Math.floor(timestamp / 1000);
};

const roomId = (value) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 0xffffffff) {
    throw new TypeError('media room ID must be an unsigned 32-bit integer');
  }
  return parsed;
};

const websocketUrl = () => {
  const url = new URL('/ws', settings.integrations.mediaPublicBaseUrl || settings.integrations.mediaBaseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
};

class MediaAdapter {
  async command(path, body = {}, { allowProviderError = false } = {}) {
    const payload = await requestJson(settings.integrations.mediaBaseUrl, path, {
      method: 'POST',
      body: { pass: settings.integrations.mediaApiPassword, ...body },
      timeoutMs: settings.integrations.timeoutMs,
    });
    if (payload?.status !== 'success' && !allowProviderError) {
      const error = errors.unavailable('MEDIA_PROVIDER_ERROR', 'Медиасервер отклонил запрос');
      error.providerMessage = String(payload?.msg ?? 'unknown media provider error').slice(0, 500);
      throw error;
    }
    return payload;
  }

  async createRoom(_sessionId, interval) {
    const timeStart = asUnixSeconds(interval.plannedAt, 'plannedAt');
    const timeStop = asUnixSeconds(interval.plannedEndAt, 'plannedEndAt');
    const payload = await this.command('/createRoom', { timeStart, timeStop });
    const externalId = String(roomId(payload.roomID));
    for (const field of ['listener_pin', 'speaker_pin', 'coturn_user', 'coturn_pass']) {
      if (typeof payload[field] !== 'string' || !payload[field]) {
        throw errors.unavailable('MEDIA_CONTRACT_INVALID', `Медиасервер не вернул ${field}`);
      }
    }
    return {
      provider: settings.integrations.mediaProvider,
      externalId,
      credentialCiphertext: sealMediaCredentials({
        roomID: externalId,
        listenerPin: payload.listener_pin,
        speakerPin: payload.speaker_pin,
        coturnUser: payload.coturn_user,
        coturnPass: payload.coturn_pass,
      }),
    };
  }

  issueJoinCredentials(credentialCiphertext, voiceRole) {
    const credentials = openMediaCredentials(credentialCiphertext);
    const speaker = voiceRole === 'speaker';
    const expiresAtSeconds = Number(String(credentials.coturnUser).split(':', 1)[0]);
    if (!Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds <= 0) {
      throw errors.unavailable('MEDIA_CONTRACT_INVALID', 'Медиасервер вернул некорректный срок TURN credentials');
    }
    return {
      websocketUrl: websocketUrl(),
      roomID: Number(credentials.roomID),
      pin: speaker ? credentials.speakerPin : credentials.listenerPin,
      coturn_user: credentials.coturnUser,
      coturn_pass: credentials.coturnPass,
      role: speaker ? 'speaker' : 'listener',
      capabilities: { subscribe: true, publish: speaker },
      expiresAt: new Date(expiresAtSeconds * 1000),
    };
  }

  issueGuestJoinCredentials(credentialCiphertext) {
    return this.issueJoinCredentials(credentialCiphertext, 'listener');
  }

  // The documented SFU contract uses room-wide PINs and has no per-connection ACL endpoint.
  revokeConnection() {
    throw errors.unavailable(
      'MEDIA_PROVIDER_CAPABILITY_UNAVAILABLE',
      'Медиасервер не поддерживает отзыв отдельного соединения',
    );
  }

  applyParticipantAccess() {
    // The current provider uses room-wide speaker/listener PINs. Persisting the
    // new voice role is enough for the next media-token request; an active
    // client reconnects when its mediaAccessVersion changes.
    return Promise.resolve({ applied: false, reconnectRequired: true });
  }

  finishRoom(externalRoomId) {
    if (!externalRoomId) return Promise.resolve({ status: 'success' });
    return this.command('/deleteRoom', { roomID: roomId(externalRoomId) });
  }

  startRecording(externalRoomId, plannedEndAt) {
    return this.command('/startRecord', {
      roomID: roomId(externalRoomId),
      timeStop: asUnixSeconds(plannedEndAt, 'plannedEndAt'),
    });
  }

  stopRecording(externalRoomId, needClose = false) {
    return this.command('/stopRecord', { roomID: roomId(externalRoomId), needClose });
  }

  async getRoomState(externalRoomId) {
    const id = roomId(externalRoomId);
    const payload = await this.command('/getRoomList');
    const room = Array.isArray(payload.roomList) ? payload.roomList.find((candidate) => candidate.roomID === id) : null;
    if (!room) return { status: 'closed', externalId: String(id) };
    return { status: room.active ? 'ready' : 'creating', externalId: String(id) };
  }

  async getJobState(externalRoomId) {
    const id = roomId(externalRoomId);
    const payload = await this.command('/checkRecord', { roomID: id }, { allowProviderError: true });
    if (payload?.status === 'success' && typeof payload.link === 'string' && payload.link.startsWith('/getRecord/')) {
      return { status: 'succeeded', externalJobId: String(id), storageKey: payload.link };
    }
    if (payload?.status === 'error' && payload.msg === 'Have no record for this room') {
      return { status: 'running', externalJobId: String(id) };
    }
    throw errors.unavailable('MEDIA_PROVIDER_ERROR', 'Не удалось проверить запись на медиасервере');
  }

  getPlayback(recordPath) {
    if (typeof recordPath !== 'string' || !/^\/getRecord\/[^/]+$/.test(recordPath)) {
      throw errors.unavailable('MEDIA_CONTRACT_INVALID', 'Некорректная ссылка на запись медиасервера');
    }
    return {
      url: new URL(
        recordPath,
        settings.integrations.mediaPublicBaseUrl || settings.integrations.mediaBaseUrl,
      ).toString(),
    };
  }

  async health() {
    const payload = await this.command('/getRoomList', { start: 0, count: 0 });
    return payload?.status === 'success';
  }
}

module.exports = { MediaAdapter, media: new MediaAdapter(), asUnixSeconds };
