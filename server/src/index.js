'use strict';

const { createRelay, SERVICE_NAME, SERVICE_VERSION } = require('./relay');

const port = Number.parseInt(process.env.PORT ?? '8787', 10) || 8787;
const accessKey = process.env.ACCESS_KEY ?? '';

if (!accessKey || accessKey.length < 12) {
  console.error(
    '[kakao-even-g2] ACCESS_KEY environment variable is required (12+ characters). ' +
      'Set it in Render → Environment or in server/.env for local development.',
  );
  process.exit(1);
}

const { server } = createRelay({ accessKey });

server.listen(port, '0.0.0.0', () => {
  console.log(`[kakao-even-g2] ${SERVICE_NAME} v${SERVICE_VERSION} listening on :${port}`);
});

function shutdown(signal) {
  console.log(`[kakao-even-g2] ${signal} received, closing…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
