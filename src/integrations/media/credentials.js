const crypto = require('node:crypto');
const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');

function key() {
  const secret = settings.integrations.mediaCredentialSecret;
  if (!secret) throw errors.unavailable('MEDIA_CREDENTIAL_STORE_UNAVAILABLE', 'Не настроено шифрование медиаданных');
  return crypto.createHash('sha256').update(secret).digest();
}

function sealMediaCredentials(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

function openMediaCredentials(value) {
  try {
    const [version, iv, tag, encrypted, extra] = String(value ?? '').split('.');
    if (version !== 'v1' || !iv || !tag || !encrypted || extra) throw new Error('invalid envelope');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]);
    const credentials = JSON.parse(plain.toString('utf8'));
    for (const field of ['roomID', 'listenerPin', 'speakerPin', 'coturnUser', 'coturnPass']) {
      if (typeof credentials[field] !== 'string' || !credentials[field]) throw new Error(`missing ${field}`);
    }
    return credentials;
  } catch (cause) {
    const error = errors.unavailable('MEDIA_CREDENTIALS_INVALID', 'Медиаданные комнаты недоступны');
    error.cause = cause;
    throw error;
  }
}

module.exports = { sealMediaCredentials, openMediaCredentials };
