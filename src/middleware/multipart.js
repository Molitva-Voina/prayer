const { errors } = require('../errors/app-error');

function multipartFile({ limit, field = 'file' }) {
  return (req, _res, next) => {
    const type = req.headers['content-type'] ?? '';
    const match = type.match(/^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) return next(errors.unsupportedMedia());
    const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit + 65536) req.destroy(errors.payloadTooLarge());
      else chunks.push(chunk);
    });
    req.on('error', next);
    req.on('end', () => {
      try {
        const buffer = Buffer.concat(chunks);
        const marker = Buffer.concat([Buffer.from('\r\n'), boundary]);
        const parts = [];
        let start = boundary.length + 2;
        while (start < buffer.length) {
          const end = buffer.indexOf(marker, start);
          if (end < 0) break;
          parts.push(buffer.subarray(start, end));
          start = end + marker.length + 2;
        }
        for (const part of parts) {
          const split = part.indexOf(Buffer.from('\r\n\r\n'));
          if (split < 0) continue;
          const headers = part.subarray(0, split).toString('utf8');
          const name = headers.match(/name="([^"]+)"/i)?.[1];
          const filename = headers.match(/filename="([^"]*)"/i)?.[1];
          if (name === field && filename !== undefined) {
            const mimeType = headers
              .match(/content-type:\s*([^\r\n]+)/i)?.[1]
              ?.trim()
              .toLowerCase();
            const data = part.subarray(split + 4);
            if (data.length > limit) throw errors.payloadTooLarge();
            req.file = { buffer: data, mimeType, filename };
            return next();
          }
        }
        throw errors.badRequest('VALIDATION_FAILED', `Поле ${field} обязательно`);
      } catch (error) {
        next(error);
      }
    });
  };
}
module.exports = { multipartFile };
