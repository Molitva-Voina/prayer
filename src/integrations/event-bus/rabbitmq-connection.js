const fs = require('node:fs');

function requiredFile(name, file) {
  if (!file) throw new Error(`${name} is required for AMQPS`);
  try {
    return fs.readFileSync(file);
  } catch (error) {
    throw new Error(`${name} cannot be read: ${error.code ?? error.message}`);
  }
}

function rabbitMqConnection(runtime, connectionName) {
  const parsed = new URL(runtime.rabbitMqUrl);
  if (runtime.rabbitMqPasswordFile) {
    const password = requiredFile('RABBITMQ_PASSWORD_FILE', runtime.rabbitMqPasswordFile).toString('utf8').trim();
    if (!password) throw new Error('RABBITMQ_PASSWORD_FILE must not be empty');
    parsed.password = password;
  }
  const options = { clientProperties: { connection_name: connectionName } };
  if (parsed.protocol === 'amqps:') {
    options.ca = [requiredFile('RABBITMQ_TLS_CA_FILE', runtime.rabbitMqTlsCaFile)];
    options.cert = requiredFile('RABBITMQ_TLS_CERT_FILE', runtime.rabbitMqTlsCertFile);
    options.key = requiredFile('RABBITMQ_TLS_KEY_FILE', runtime.rabbitMqTlsKeyFile);
    options.servername = runtime.rabbitMqTlsServername || parsed.hostname;
    options.rejectUnauthorized = true;
  }
  return { url: parsed.toString(), options };
}

module.exports = { rabbitMqConnection };
