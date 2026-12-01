// Серверный режим: принимает вебхуки Авито и сразу запускает синхронизацию,
// плюс раз в SYNC_INTERVAL_MIN минут делает полную сверку на случай, если
// вебхук потерялся.
//
//   node avito-amocrm/server.mjs                     — запустить сервер
//   node avito-amocrm/server.mjs --register-webhook  — подписать Авито на PUBLIC_URL
//   node avito-amocrm/server.mjs --show-webhooks     — показать текущие подписки
//
// Переменные: всё из sync.mjs + PORT, PUBLIC_URL, WEBHOOK_SECRET, SYNC_INTERVAL_MIN.

import http from 'node:http';
import { runSync, avito, log } from './sync.mjs';

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.WEBHOOK_SECRET || '';
const INTERVAL_MIN = Number(process.env.SYNC_INTERVAL_MIN || 10);
const PATH = `/avito/webhook/${SECRET}`;

if (!SECRET || SECRET.length < 16) {
  console.error('WEBHOOK_SECRET должен быть задан, не короче 16 символов (это часть адреса вебхука).');
  process.exit(1);
}

const arg = process.argv[2];
if (arg === '--register-webhook') {
  const base = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
  if (!base.startsWith('https://')) {
    console.error('PUBLIC_URL должен начинаться с https://');
    process.exit(1);
  }
  const url = `${base}${PATH}`;
  const r = await avito('/messenger/v3/webhook', { method: 'POST', body: { url } });
  log('Вебхук Авито зарегистрирован', JSON.stringify(r));
  process.exit(0);
}
if (arg === '--show-webhooks') {
  log(JSON.stringify(await avito('/messenger/v1/subscriptions', { method: 'POST' }), null, 2));
  process.exit(0);
}

// Синхронизации не идут параллельно: если во время прогона пришёл вебхук,
// после него запускается ещё один прогон.
let running = false;
let again = false;
let lastOk = 0;
let lastError = '';

async function sync(reason) {
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      log(`Синхронизация (${reason})`);
      try {
        await runSync();
        lastOk = Date.now();
        lastError = '';
      } catch (e) {
        lastError = e.message;
        log(`Ошибка синхронизации: ${e.message}`);
      }
      reason = 'повтор после вебхука';
    } while (again);
  } finally {
    running = false;
  }
}

let debounce;
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const stale = Date.now() - lastOk > INTERVAL_MIN * 3 * 60_000;
    res.writeHead(stale ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: !stale, lastOk: lastOk ? new Date(lastOk).toISOString() : null, lastError }));
    return;
  }
  if (req.method === 'POST' && req.url === PATH) {
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) req.destroy(); });
    req.on('end', () => {
      // Авито ждёт быстрый ответ 200; сама обработка — после.
      res.writeHead(200).end('ok');
      clearTimeout(debounce);
      debounce = setTimeout(() => sync('вебхук'), 3000);
    });
    return;
  }
  res.writeHead(404).end();
});

server.listen(PORT, '127.0.0.1', () => {
  log(`Слушаю 127.0.0.1:${PORT}, вебхук: ${PATH.replace(SECRET, '<WEBHOOK_SECRET>')}`);
  sync('запуск');
  setInterval(() => sync('по расписанию'), INTERVAL_MIN * 60_000);
});
