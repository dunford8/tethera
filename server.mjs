import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const adminToken = process.env.ADMIN_TOKEN;
const depositAddress = process.env.TON_DEPOSIT_ADDRESS;
const dataPath = process.env.DATA_FILE || join(root, 'data', 'store.json');
const allowDevAuth = process.env.ALLOW_DEV_AUTH === 'true';

if (!depositAddress) throw new Error('TON_DEPOSIT_ADDRESS is required.');
if (!botToken && !allowDevAuth) throw new Error('TELEGRAM_BOT_TOKEN is required outside development.');

async function readStore() {
  try { return JSON.parse(await readFile(dataPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { users: {}, deposits: [], audit: [] }; throw error; }
}
async function saveStore(store) {
  await mkdir(dirname(dataPath), { recursive: true });
  const temporary = `${dataPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(store, null, 2));
  await rename(temporary, dataPath);
}
function verifyInitData(initData) {
  const params = new URLSearchParams(initData), received = params.get('hash'); params.delete('hash');
  if (!received) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const check = [...params].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(check).digest('hex');
  if (received.length !== expected.length || !timingSafeEqual(Buffer.from(received), Buffer.from(expected))) return null;
  try { return JSON.parse(params.get('user')); } catch { return null; }
}
function currentUser(request) {
  const telegramUser = verifyInitData(request.headers['x-telegram-init-data'] || '');
  if (telegramUser) return { id: String(telegramUser.id), displayName: [telegramUser.first_name, telegramUser.last_name].filter(Boolean).join(' ') || telegramUser.username || 'Пользователь' };
  return allowDevAuth ? { id: 'development', displayName: 'Режим разработки' } : null;
}
function send(response, status, body) { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); }
async function parseBody(request) { let raw = ''; for await (const chunk of request) raw += chunk; try { return JSON.parse(raw || '{}'); } catch { throw new Error('Invalid JSON'); } }
function safeAmount(value) { const amount = Number(value); return Number.isFinite(amount) && amount > 0 && amount <= 1_000_000 && /^\d+(\.\d{1,6})?$/.test(String(value)) ? amount : null; }
function safeBalance(value) { const amount = Number(value); return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000 && /^\d+(\.\d{1,6})?$/.test(String(value)) ? amount : null; }
function isAdmin(request) { return Boolean(adminToken) && request.headers['x-admin-token'] === adminToken; }

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(await readFile(join(root, 'index.html'))); return;
    }
    if (request.method === 'GET' && url.pathname === '/admin') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); response.end(await readFile(join(root, 'admin.html'))); return;
    }
    if (request.method === 'GET' && url.pathname === '/api/config') return send(response, 200, { network: 'TON', asset: 'USDT', depositAddress });
    const store = await readStore();
    store.audit ??= [];
    if (request.method === 'GET' && url.pathname === '/api/admin/overview') {
      if (!isAdmin(request)) return send(response, 403, { error: 'Доступ оператора запрещён.' });
      const users = Object.entries(store.users).map(([id, user]) => ({ id, displayName: user.displayName, balance: user.balance })).sort((a, b) => b.balance - a.balance);
      const deposits = [...store.deposits].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(item => ({ ...item, userName: store.users[item.userId]?.displayName || item.userId }));
      return send(response, 200, { users, deposits, audit: store.audit.slice(-50).reverse() });
    }
    if (request.method === 'POST' && /^\/api\/admin\/deposits\/[^/]+\/confirm$/.test(url.pathname)) {
      if (!isAdmin(request)) return send(response, 403, { error: 'Доступ оператора запрещён.' });
      const deposit = store.deposits.find(item => item.id === url.pathname.split('/')[4]);
      if (!deposit || deposit.status !== 'pending') return send(response, 404, { error: 'Заявка не найдена.' });
      deposit.status = 'confirmed'; deposit.confirmedAt = new Date().toISOString();
      store.users[deposit.userId].balance = Number((store.users[deposit.userId].balance + deposit.amount).toFixed(6));
      store.audit.push({ id: randomUUID(), type: 'Подтверждён депозит', amount: deposit.amount, userId: deposit.userId, userName: store.users[deposit.userId].displayName, createdAt: deposit.confirmedAt });
      await saveStore(store); return send(response, 200, { ok: true, deposit });
    }
    if (request.method === 'POST' && /^\/api\/admin\/users\/[^/]+\/balance$/.test(url.pathname)) {
      if (!isAdmin(request)) return send(response, 403, { error: 'Доступ оператора запрещён.' });
      const userId = decodeURIComponent(url.pathname.split('/')[4]), userRecord = store.users[userId];
      const input = await parseBody(request), amount = safeBalance(input.amount), mode = input.mode;
      if (!userRecord || amount === null || !['set', 'add'].includes(mode)) return send(response, 400, { error: 'Некорректные данные для изменения баланса.' });
      const before = userRecord.balance;
      userRecord.balance = mode === 'set' ? amount : Number((before + amount).toFixed(6));
      store.audit.push({ id: randomUUID(), type: mode === 'set' ? 'Баланс установлен вручную' : 'Баланс пополнен вручную', amount: userRecord.balance, before, userId, userName: userRecord.displayName, createdAt: new Date().toISOString() });
      await saveStore(store); return send(response, 200, { ok: true, balance: userRecord.balance });
    }
    const user = currentUser(request);
    if (!user) return send(response, 401, { error: 'Откройте приложение через Telegram.' });
    store.users[user.id] ??= { displayName: user.displayName, balance: 0 };
    if (request.method === 'GET' && url.pathname === '/api/me') {
      const deposits = store.deposits.filter(item => item.userId === user.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return send(response, 200, { user: store.users[user.id], balance: store.users[user.id].balance, deposits });
    }
    if (request.method === 'POST' && url.pathname === '/api/deposits') {
      const input = await parseBody(request), txHash = String(input.txHash || '').trim(), amount = safeAmount(input.amount);
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(txHash) || !amount) return send(response, 400, { error: 'Неверный хеш транзакции или сумма.' });
      if (store.deposits.some(item => item.txHash === txHash)) return send(response, 409, { error: 'Эта транзакция уже была заявлена.' });
      store.deposits.push({ id: randomUUID(), userId: user.id, txHash, amount, status: 'pending', createdAt: new Date().toISOString() });
      await saveStore(store); return send(response, 201, { ok: true });
    }
    send(response, 404, { error: 'Not found' });
  } catch (error) {
    console.error(error); send(response, 500, { error: 'Внутренняя ошибка сервера.' });
  }
});
server.listen(port, () => console.log(`Tethera listening on :${port}`));
