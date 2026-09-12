const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { legacyPasswordCallback } = require('../../src/middleware/raw-callback');
const { errorHandler } = require('../../src/middleware/error-handler');

test('legacy media callback accepts the documented password envelope without HMAC headers', async () => {
  const app = express();
  app.post('/internal/v1/media/record', ...legacyPasswordCallback('backend-pass'), (req, res) =>
    res.json({ result: req.body.method }),
  );
  app.use(errorHandler);
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/internal/v1/media/record`;
  try {
    const payload = {
      type: 'mediaserver',
      pass: 'backend-pass',
      method: 'reportSaveMediaTranslation',
      data: { roomID: 314, mediaUrl: '/getRecord/hash-314' },
    };
    const accepted = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { result: 'reportSaveMediaTranslation' });

    const rejected = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, pass: 'wrong' }),
    });
    assert.equal(rejected.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('legacy Transcriber callback uses its own password envelope', async () => {
  const app = express();
  app.post('/internal/v1/transcription/result', ...legacyPasswordCallback('transcriber-pass'), (req, res) =>
    res.json({ result: req.body.method }),
  );
  app.use(errorHandler);
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/internal/v1/transcription/result`;
  try {
    const payload = {
      type: 'transcribation',
      pass: 'transcriber-pass',
      method: 'reportSaveMediaTranscribation',
      data: { roomID: 314, transcribation: 'Текст расшифровки' },
    };
    const accepted = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { result: 'reportSaveMediaTranscribation' });

    const rejected = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, pass: 'media-pass' }),
    });
    assert.equal(rejected.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
