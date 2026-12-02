const app = require('./app');
const config = require('./config');
const { db } = require('./db/supabase');

let server = null;

async function startServer() {
  try {
    await db.verifyConnection();
    console.log('[Database] Verified live Supabase PostgreSQL connection.');
  } catch (err) {
    console.error('[Server FATAL] Cannot start server without a working Supabase PostgreSQL connection:', err.message);
    process.exit(1);
  }

  server = app.listen(config.port, () => {
    console.log('====================================================');
    console.log(' Scale Test Series Production Backend Running');
    console.log(` Port: ${config.port}`);
    console.log(` Environment: ${config.nodeEnv}`);
    console.log(` Health: http://localhost:${config.port}/health`);
    console.log('====================================================');
  });
}

// Graceful Shutdown
function handleShutdown(signal) {
  console.log(`\n[Server] Received ${signal}. Closing HTTP server...`);
  if (server) {
    server.close(() => {
      console.log('[Server] HTTP server closed gracefully.');
      process.exit(0);
    });
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

startServer();

module.exports = { startServer };
