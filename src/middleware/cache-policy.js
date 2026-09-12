function authAwareCache(req, res, next) {
  if (req.method === 'GET') {
    res.vary('Authorization');
    res.set('Cache-Control', req.auth ? 'private, no-store' : 'public, max-age=30');
  }
  next();
}

module.exports = { authAwareCache };
