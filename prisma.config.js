require('./src/config/load-env');
const { defineConfig } = require('prisma/config');

module.exports = defineConfig({
  schema: 'src/api/models',
  migrations: { path: 'src/api/models/migrations' },
  ...(process.env.DATABASE_URL
    ? {
        datasource: {
          url: process.env.DATABASE_URL,
          ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
        },
      }
    : {}),
});
