const { randomUUID } = require('node:crypto');

module.exports = (req, res, next) => {
  const incoming = req.get('x-request-id');
  req.id = incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming) ? incoming : randomUUID();
  res.set('X-Request-ID', req.id);
  next();
};
