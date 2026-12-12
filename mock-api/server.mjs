// Tiny stand-in for the real API. Each instance reports which environment it is.
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 4000);
const API_ENV = process.env.API_ENV ?? 'local';

const services = [
  { id: 1, name: 'payments', status: 'up', p95Ms: 120 },
  { id: 2, name: 'ledger', status: 'degraded', p95Ms: 480 },
  { id: 3, name: 'notifications', status: 'up', p95Ms: 90 },
];

createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/api/services') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ env: API_ENV, services }));
    return;
  }
  if (req.url === '/healthz') { res.end('ok'); return; }
  res.statusCode = 404;
  res.end('not found');
}).listen(PORT, () => console.log(`mock-api [${API_ENV}] on :${PORT}`));
