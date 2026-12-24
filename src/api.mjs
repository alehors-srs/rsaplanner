import { customRepeat } from './store.mjs';

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
};
const idleLimit = 30 * 24 * 60 * 60 * 1000;
const absoluteLimit = 180 * 24 * 60 * 60 * 1000;
const cookieName = 'planner_session';
const loginAssets = new Set([
  '/style.css', '/icon.svg', '/manifest.webmanifest', '/favicon.png', '/rsa.png',
  '/apple-touch-icon.png', '/rsa-192.png', '/rsa-maskable.png', '/rsa-512.png'
]);
const encoder = new TextEncoder();

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function validCredentials(form, secret) {
  if (form.get('username') !== 'planner') return false;
  const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  const [given, expected] = await Promise.all([digest(form.get('password') || ''), digest(secret)]);
  let mismatch = 0;
  for (let i = 0; i < given.length; i++) mismatch |= given[i] ^ expected[i];
  return mismatch === 0;
}

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

function newToken(remember) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  // Keep the persistence flag inside the opaque token so the database only needs its hash and dates.
  bytes[0] = (bytes[0] & 127) | (remember ? 128 : 0);
  return hex(bytes);
}

function readToken(request) {
  const cookie = request.headers.get('Cookie') || '';
  return /(?:^|;\s*)planner_session=([a-f0-9]{64})(?=;|$)/.exec(cookie)?.[1];
}

async function tokenHash(token, secret) {
  // Changing the password changes all lookups without storing a password verifier in the database.
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode('planner-session:' + token))));
}

function sessionCookie(url, token, expiresAt) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  const expires = expiresAt === undefined ? '' : '; Expires=' + new Date(expiresAt).toUTCString();
  return cookieName + '=' + token + '; Path=/; HttpOnly; SameSite=Lax' + secure + expires;
}

function loginPage(method, invalid = false, remember = false) {
  const body = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#F3F6FB">
  <title>Вход · rsaplanner</title>
  <link rel="icon" href="/favicon.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta name="apple-mobile-web-app-title" content="rsaplanner">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="stylesheet" href="/style.css">
</head>
<body class="login-page">
  <main class="login-card">
    <div class="brand"><img src="/rsa.png" width="42" height="42" alt=""><h1>rsaplanner</h1></div>
    <form method="post" action="/login">
      <label>Логин<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
      <label>Пароль<input name="password" type="password" autocomplete="current-password" required></label>
      <label class="check"><input name="remember" type="checkbox" value="yes"${remember ? ' checked' : ''}> Запомнить на этом устройстве</label>
      ${invalid ? '<p class="error" role="alert">Неверный логин или пароль.</p>' : ''}
      <button class="primary" type="submit">Войти</button>
    </form>
  </main>
</body>
</html>`;
  return new Response(method === 'HEAD' ? null : body, {
    status: invalid ? 401 : 200,
    // A native form POST needs its same-origin Origin header for the login check.
    headers: { ...headers, 'Referrer-Policy': 'same-origin', 'Content-Type': 'text/html; charset=utf-8' }
  });
}

async function serveAsset(assets, request) {
  const asset = await assets(request);
  const merged = new Headers(asset.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(asset.body, { status: asset.status, headers: merged });
}

function field(value, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    fail(400, 'Проверьте заполнение полей.');
  }
  return value.trim();
}

function date(value) {
  if (value === '') return '';
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, 'Некорректная дата.');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) fail(400, 'Некорректная дата.');
  return value;
}

function boolean(value) {
  if (typeof value !== 'boolean') fail(400, 'Некорректный статус.');
  return value;
}

function revision(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail(400, 'Некорректная версия записи.');
  return value;
}

function parseTask(body) {
  if (!Array.isArray(body.steps) || body.steps.length > 50) fail(400, 'Можно добавить до 50 подзадач.');
  const planned = date(body.planned);
  const time = body.time;
  const endTime = body.endTime;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (typeof time !== 'string' || typeof endTime !== 'string' ||
      (time && (!planned || !clock.test(time))) ||
      (endTime && (!time || !clock.test(endTime) || endTime <= time))) {
    fail(400, 'Укажите дату и проверьте время начала и окончания.');
  }
  if (body.kind !== 'task' && body.kind !== 'event') fail(400, 'Некорректный тип записи.');
  if (body.kind === 'event' && !planned) fail(400, 'Укажите дату события.');
  const sectionId = body.sectionId === null ? null : field(body.sectionId, 36, true);
  const repeat = body.repeat === undefined ? '' : body.repeat;
  if (!['', 'daily', 'weekdays', 'weekly', 'biweekly', 'monthly', 'yearly'].includes(repeat) && !customRepeat(repeat)) {
    fail(400, 'Некорректный повтор записи.');
  }
  const task = {
    title: field(body.title, 160, true), notes: field(body.notes, 4000),
    kind: body.kind, planned, deadline: date(body.deadline), time, endTime,
    ...(repeat && { repeat }), done: boolean(body.done),
    steps: body.steps.map(step => {
      if (!step || typeof step !== 'object') fail(400, 'Некорректная подзадача.');
      return { title: field(step.title, 160, true), done: boolean(step.done), planned: date(step.planned) };
    })
  };
  return { sectionId, task };
}

function requireSameOrigin(request, url) {
  if (request.headers.get('Origin') !== url.origin) fail(403, 'Запрос отклонён.');
}

async function readText(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'Пустой запрос.');
  const decoder = new TextDecoder();
  let raw = '';
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      fail(413, 'Запрос слишком большой.');
    }
    raw += decoder.decode(value, { stream: true });
  }
  return raw + decoder.decode();
}

async function readBody(request, url) {
  requireSameOrigin(request, url);
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) {
    fail(403, 'Запрос отклонён.');
  }
  const raw = await readText(request, 65536);
  let body;
  try { body = JSON.parse(raw); } catch { fail(400, 'Некорректный JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Некорректные данные.');
  return body;
}

export function createApp({ store, secret, assets }) {
  return async request => {
    const url = new URL(request.url);
    const json = (data, status = 200) => Response.json(data, { status, headers });
    if (!secret || !/^[A-Za-z0-9_-]{24,128}$/.test(secret)) {
      return json({ error: 'Настройте PLANNER_PASSWORD перед запуском.' }, 503);
    }
    const { pathname } = url;
    const { method } = request;
    const isApi = pathname.startsWith('/api/');
    const isRead = method === 'GET' || method === 'HEAD';
    const unauthorized = () => json({ error: 'Войдите в ежедневник.' }, 401);
    try {
      if (isRead && loginAssets.has(pathname)) return await serveAsset(assets, request);
      const token = readToken(request);
      const hash = token && await tokenHash(token, secret);
      if (method === 'POST' && pathname === '/login') {
        requireSameOrigin(request, url);
        if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get('Content-Type') || '')) {
          fail(403, 'Запрос отклонён.');
        }
        const form = new URLSearchParams(await readText(request, 4096));
        const remember = form.get('remember') === 'yes';
        if (!await validCredentials(form, secret)) return loginPage(method, true, remember);
        const nextToken = newToken(remember);
        const nextHash = await tokenHash(nextToken, secret);
        const now = Date.now();
        const expiresAt = now + idleLimit;
        await store.createSession(nextHash, now, expiresAt);
        if (hash) await store.revokeSession(hash);
        return new Response(null, {
          status: 303,
          headers: { ...headers, Location: '/', 'Set-Cookie': sessionCookie(url, nextToken, remember ? expiresAt : undefined) }
        });
      }
      if (method === 'POST' && pathname === '/api/logout') {
        requireSameOrigin(request, url);
        if (hash) await store.revokeSession(hash);
        return new Response(null, {
          status: 204,
          headers: { ...headers, 'Set-Cookie': sessionCookie(url, '', 0) + '; Max-Age=0' }
        });
      }
      if (!hash || !await store.hasSession(hash, Date.now())) {
        if (!isApi && isRead) return loginPage(method);
        return unauthorized();
      }
      if (!isApi) {
        if (!isRead) return json({ error: 'Метод недоступен.' }, 405);
        return await serveAsset(assets, request);
      }
      if (method === 'GET' && (pathname === '/api/state' || pathname === '/api/export')) {
        const data = { version: 1, ...(await store.snapshot()) };
        if (pathname === '/api/state' && request.headers.get('X-Planner-Visit') === '1') {
          const expiresAt = await store.renewSession(hash, Date.now(), idleLimit, absoluteLimit);
          if (expiresAt === undefined) return unauthorized();
          if (parseInt(token[0], 16) >= 8) {
            return Response.json(data, { headers: { ...headers, 'Set-Cookie': sessionCookie(url, token, expiresAt) } });
          }
        }
        return json(data);
      }
      const priority = /^\/api\/tasks\/([a-f0-9-]{36})\/priority$/.exec(pathname);
      if (priority) {
        if (method !== 'PUT') return json({ error: 'Метод недоступен.' }, 405);
        const body = await readBody(request, url);
        const saved = await store.setPriority(priority[1], revision(body.revision), boolean(body.priority));
        if (!saved) fail(409, 'Задача изменилась или удалена. Проверьте список и повторите действие.');
        return json({ ok: true, ...saved });
      }
      const match = /^\/api\/(tasks|sections)(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
      if (!match) return json({ error: 'Страница не найдена.' }, 404);
      const [, collection, id] = match;
      const write = (!id && method === 'POST') || (id && method === 'PUT');
      const remove = id && method === 'DELETE';
      if (!write && !remove) return json({ error: 'Метод недоступен.' }, 405);
      const body = await readBody(request, url);
      if (collection === 'sections' && remove) {
        if (!await store.deleteSection(id)) fail(404, 'Раздел не найден.');
      } else if (collection === 'sections') {
        const name = field(body.name, 48, true);
        if (!['blue', 'green', 'violet', 'orange', 'pink'].includes(body.color)) fail(400, 'Выберите цвет.');
        if (!await store.saveSection(id, { name, color: body.color })) fail(404, 'Раздел не найден.');
      } else if (remove) {
        if (!await store.deleteTask(id, revision(body.revision))) fail(409, 'Запись уже изменилась. Закройте карточку и откройте её снова.');
      } else {
        const taskBody = id ? body : { notes: '', deadline: '', ...body };
        const { sectionId, task } = parseTask(taskBody);
        const completedOn = date(body.completedOn ?? '');
        const saved = await store.saveTask(id, id ? revision(body.revision) : null, sectionId, task, completedOn);
        if (!saved) {
          fail(409, 'Запись уже изменилась. Закройте карточку и откройте её снова.');
        }
        return json({ ok: true, ...saved }, id ? 200 : 201);
      }
      return json({ ok: true }, method === 'POST' ? 201 : 200);
    } catch (error) {
      if (error.status) return json({ error: error.message }, error.status);
      if (String(error.message).includes('FOREIGN KEY constraint failed')) {
        return json({ error: 'Раздел не найден.' }, 400);
      }
      return json({ error: 'Ошибка сохранения или загрузки. Попробуйте ещё раз.' }, 500);
    }
  };
}
