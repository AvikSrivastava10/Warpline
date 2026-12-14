const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

const role = process.argv[2];
const { STORE_URL, API_URL, DEMO_MESSAGE, DEMO_FAIL_MIGRATION } = process.env;
let migrated = false;

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.text();
}

function serve(handler, marker) {
  createServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      res.statusCode = 503;
      res.end(error.message);
    }
  }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log(marker));
}

async function main() {
  switch (role) {
    case 'store':
      await delay(450);
      serve((req, res) => {
        if (req.url === '/migrate' && req.method === 'POST') migrated = true;
        if (!migrated && req.url === '/data') res.statusCode = 503;
        res.end(DEMO_MESSAGE);
      }, 'STORE_LISTENING');
      break;
    case 'migrate':
      if (DEMO_FAIL_MIGRATION === '1') throw new Error('Intentional migration failure');
      await request(STORE_URL + '/migrate', { method: 'POST' });
      console.log('MIGRATION_DONE');
      break;
    case 'api':
      await request(STORE_URL + '/data');
      await delay(450);
      serve(async (_req, res) => res.end(await request(STORE_URL + '/data')), 'API_LISTENING');
      break;
    case 'web':
      await request(API_URL + '/health');
      serve(async (_req, res) => res.end('web: ' + await request(API_URL + '/data')), 'WEB_READY');
      break;
    case 'worker':
      console.log('WORKER_READY');
      setInterval(() => {}, 1000);
      break;
    default:
      throw new Error('Unknown demo role: ' + role);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
