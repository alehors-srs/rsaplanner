import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/api.mjs';
import { createStore, sqliteAdapter } from '../src/store.mjs';
import worker from '../src/worker.mjs';

const origin = 'https://planner.example';
const secret = 'local_test_password_long_enough';
const day = 86400000;
const start = Date.UTC(2026, 11, 1, 12);
const visit = { 'X-Planner-Visit': '1' };
const otherOrigin = { Origin: 'https://other.example' };

function fixture(t, useWorker, { beforeQuery, baseUrl = origin } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const migration of ['0001_initial.sql', '0002_sessions.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }
  const assets = () => new Response('Planner');
  const adapter = {
    ...sqliteAdapter(db),
    async all(sql, ...values) {
      if (beforeQuery) await beforeQuery(sql);
      return db.prepare(sql).all(...values);
    },
    run: (sql, ...values) => db.prepare(sql).run(...values).changes
  };
  let password = secret;
  const store = createStore(adapter);
  const app = useWorker ? request => worker.fetch(request, {
    PLANNER_PASSWORD: password, ASSETS: { fetch: assets },
    DB: { batch: statements => adapter.batch(statements.map(statement => statement.command)).map(changes => ({ meta: { changes } })), prepare: sql => ({ bind: (...values) => ({
      command: [sql, ...values],
      all: async () => ({ results: await adapter.all(sql, ...values) }),
      run: () => ({ meta: db.prepare(sql).run(...values) })
    }) }) }
  }) : request => createApp({ store, secret: password, assets })(request);
  const request = (path, method = 'GET', data, extra = {}) => app(new Request(baseUrl + path, {
    method,
    headers: {
      Origin: baseUrl,
      'Content-Type': data instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json',
      ...extra
    },
    body: data instanceof URLSearchParams ? data : data && JSON.stringify(data)
  }));
  const signIn = (fields = {}, extra = {}) => request('/login', 'POST', new URLSearchParams({
    username: 'planner', password, ...fields
  }), extra);
  return {
    request, signIn, db,
    setPassword(value) { password = value; },
    async browser(fields) {
      const response = await signIn(fields);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('Location'), '/');
      const cookie = response.headers.get('Set-Cookie');
      const Cookie = cookie.split(';')[0];
      return {
        cookie, token: Cookie.split('=')[1],
        call: (path, method, data, extra) => request(path, method, data, { Cookie, ...extra })
      };
    }
  };
}

function expiry(cookie) {
  return Date.parse(/; Expires=([^;]+)/.exec(cookie)?.[1]);
}

const task = {
  title: 'Подготовить договор', notes: 'Проверить реквизиты', kind: 'task',
  planned: '2026-11-14', deadline: '2026-11-17', time: '11:00', endTime: '12:00',
  done: false, steps: [{ title: 'Проверить приложения', planned: '2026-11-13', done: true }]
};

for (const useWorker of [false, true]) {
  const runtime = useWorker ? 'Worker binding' : 'SQLite';
  test(runtime + ' changes only task priority with a matching revision', async t => {
    const { call } = await fixture(t, useWorker).browser();
    const form = { ...task, repeat: 'daily', sectionId: null };
    const create = async data => (await (await call('/api/tasks', 'POST', data)).json()).id;
    const tasks = async () => (await (await call('/api/state')).json()).tasks;
    const id = await create(form);
    const path = '/api/tasks/' + id;
    const change = (revision, priority) => call(path + '/priority', 'PUT', { revision, priority, title: 'Ignored' });
    const [original] = await tasks();
    assert.equal(original.priority, undefined);
    assert.equal((await change(1, 'true')).status, 400);
    assert.equal((await change(undefined, true)).status, 400);
    assert.deepEqual(await (await change(1, true)).json(), { ok: true, id, revision: 2 });
    assert.equal((await change(1, false)).status, 409);
    assert.deepEqual(await tasks(), [{ ...original, priority: true, revision: 2 }]);
    const edited = { ...form, planned: '2026-11-15', title: 'Новое название', revision: 2 };
    assert.equal((await call(path, 'PUT', edited)).status, 200);
    assert.equal((await change(2, false)).status, 409);
    assert.deepEqual(await tasks(), [{ ...edited, id, priority: true, revision: 3 }]);
    assert.equal((await call(path, 'PUT', { ...edited, done: true, revision: 3, priority: false })).status, 200);
    const records = await tasks();
    assert.equal(records.length, 2);
    assert.equal(records.find(row => row.id === id).priority, true);
    assert.equal(records.find(row => row.id !== id).priority, undefined);
    assert.equal((await change(4, false)).status, 200);
    assert.equal((await tasks()).find(row => row.id === id).priority, false);
    const event = await create({ ...form, kind: 'event' });
    assert.equal((await call('/api/tasks/' + event + '/priority', 'PUT', { revision: 1, priority: true })).status, 409);
    assert.equal((await tasks()).find(row => row.id === event).revision, 1);
  });

  test(runtime + ' creates a task without notes or a deadline', async t => {
    const { call } = await fixture(t, useWorker).browser();
    assert.equal((await call('/api/sections', 'POST', { name: 'Работа', color: 'blue' })).status, 201);
    const { sections: [{ id: sectionId }] } = await (await call('/api/state')).json();
    const form = {
      title: task.title, kind: 'task', sectionId, planned: task.planned,
      time: '', endTime: '', done: false, steps: []
    };

    assert.equal((await call('/api/tasks', 'POST', { ...form, notes: null })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', { ...form, deadline: '2026-02-30' })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', form)).status, 201);

    const { tasks } = await (await call('/api/state')).json();
    assert.equal(tasks.length, 1);
    const [{ id, revision, ...saved }] = tasks;
    assert.deepEqual(saved, { ...form, notes: '', deadline: '' });
    assert.equal((await call('/api/tasks/' + id, 'PUT', { ...form, revision })).status, 400);
  });

  for (const repeat of ['weekly', 'custom:1:week']) {
    test(runtime + ' repeats events with their original time range: ' + repeat, async t => {
      const { call } = await fixture(t, useWorker).browser();
      const form = { ...task, kind: 'event', sectionId: null, repeat, deadline: '', steps: [] };
      assert.equal((await call('/api/tasks', 'POST', { ...form, repeat: 'hourly' })).status, 400);
      assert.equal((await call('/api/tasks', 'POST', form)).status, 201);
      const records = async () => (await (await call('/api/state')).json()).tasks;
      const [first] = await records();
      assert.equal((await call('/api/tasks/' + first.id, 'PUT', { ...first, done: true })).status, 200);
      const next = (await records()).filter(item => !item.done);
      assert.equal(next.length, 1);
      const { id, revision, ...saved } = next[0];
      assert.deepEqual(saved, { ...form, planned: '2026-11-21', repeatAnchor: 14 });
    });
  }

  test(runtime + ' advances a series once per completed task', async t => {
    const { call } = await fixture(t, useWorker).browser();
    const tasks = async () => (await (await call('/api/state')).json()).tasks;
    const form = { ...task, sectionId: null, repeat: 'monthly', planned: '2028-01-31', deadline: '' };
    assert.equal((await call('/api/tasks', 'POST', { ...form, repeat: 'hourly' })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', form)).status, 201);
    const initial = await tasks();
    assert.equal(initial.length, 1);
    const [first] = initial;
    const finish = item => call('/api/tasks/' + item.id, 'PUT', { ...item, done: true });
    const responses = await Promise.all([finish(first), finish(first)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    let series = await tasks();
    assert.equal(series.length, 2);
    const second = series.find(item => !item.done);
    assert.equal(second.planned, '2028-02-29');
    assert.equal(second.steps[0].done, false);
    assert.equal(second.time, form.time);
    assert.equal((await finish(series.find(item => item.done))).status, 200);
    const completed = (await tasks()).find(item => item.id === first.id);
    assert.equal((await call('/api/tasks/' + first.id, 'PUT', { ...completed, done: false })).status, 200);
    const reopened = (await tasks()).find(item => item.id === first.id);
    assert.equal(reopened.done, false);
    assert.deepEqual(reopened.steps, first.steps);
    assert.equal((await finish(reopened)).status, 200);
    assert.deepEqual((await tasks()).map(item => item.id).sort(), [first.id, second.id].sort());
    assert.equal((await finish(second)).status, 200);
    series = await tasks();
    assert.equal(series.length, 3);
    assert.equal(series.find(item => !item.done).planned, '2028-03-31');
  });

  test(runtime + ' rejects invalid custom intervals', async t => {
    const { call } = await fixture(t, useWorker).browser();
    for (const repeat of ['configure', 'custom', 'custom:', 'custom:1', 'custom::day', 'custom:1:',
      'custom:0:day', 'custom:100:week', 'custom:1.5:month', 'custom:-1:year', 'custom:01:day',
      'custom:2:hour', 'custom:1:year:extra', ['custom:1:day'], null]) {
      assert.equal((await call('/api/tasks', 'POST', { ...task, sectionId: null, repeat })).status, 400, String(repeat));
    }
  });

  test(runtime + ' keeps the custom month anchor and shifts related dates once', async t => {
    const { call } = await fixture(t, useWorker).browser();
    const records = async () => (await (await call('/api/state')).json()).tasks;
    const form = { ...task, sectionId: null, planned: '2027-07-31', deadline: '2027-08-02',
      steps: [{ ...task.steps[0], planned: '2027-07-30' }] };
    assert.equal((await call('/api/tasks', 'POST', form)).status, 201);
    const repeat = 'custom:2:month';
    const finish = item => call('/api/tasks/' + item.id, 'PUT', { ...item, repeat, done: true });
    for (const planned of ['2027-09-30', '2027-11-30', '2028-01-31']) {
      const current = (await records()).find(item => !item.done);
      assert.equal((await finish(current)).status, 200);
      const series = await records();
      const next = series.find(item => !item.done);
      assert.equal(next.planned, planned);
      assert.equal(next.repeat, repeat);
      assert.equal(next.repeatAnchor, 31);
      if (planned === '2027-09-30') {
        assert.equal(next.deadline, '2027-10-02');
        assert.equal(next.steps[0].planned, '2027-09-29');
        assert.equal(next.steps[0].done, false);
      }
      assert.equal((await finish(series.find(item => item.id === current.id))).status, 200);
      assert.equal((await records()).length, series.length);
    }
  });

  test(runtime + ' schedules each interval and handles an undated task', async t => {
    const { call } = await fixture(t, useWorker).browser();
    for (const [repeat, planned, expected] of [
      ['daily', '', '2028-01-01'], ['weekdays', '2027-12-31', '2028-01-03'],
      ['weekly', '2027-12-31', '2028-01-07'], ['biweekly', '2027-12-31', '2028-01-14'],
      ['yearly', '2028-02-29', '2029-02-28'],
      ['custom:99:day', '', '2028-04-08'],
      ['custom:3:week', '2027-12-31', '2028-01-21'],
      ['custom:6:month', '2027-08-31', '2028-02-29'],
      ['custom:1:year', '2028-02-29', '2029-02-28'],
      ['custom:4:year', '2028-02-29', '2032-02-29']
    ]) {
      const form = { ...task, sectionId: null, title: repeat, repeat, planned, time: '', endTime: '' };
      assert.equal((await call('/api/tasks', 'POST', form)).status, 201);
      const state = async () => (await (await call('/api/state')).json()).tasks.filter(item => item.title === repeat);
      const [first] = await state();
      assert.equal((await call('/api/tasks/' + first.id, 'PUT', {
        ...first, done: true, completedOn: '2027-12-31'
      })).status, 200);
      const next = (await state()).find(item => !item.done);
      assert.equal(next.planned, expected);
      assert.equal(next.repeat, repeat);
    }
  });

  test(runtime + ' protects site and API, rejects cross-origin writes', async t => {
    const { request, signIn, browser } = fixture(t, useWorker);
    const login = await request('/');
    assert.equal(login.status, 200);
    assert.match(await login.text(), /Запомнить на этом устройстве/);
    const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
    for (const path of ['/style.css', '/manifest.webmanifest', '/apple-touch-icon.png',
      '/favicon.png', '/rsa.png', ...manifest.icons.map(icon => icon.src)]) {
      const asset = await request(path);
      assert.equal(await asset.text(), 'Planner', path);
      assert.equal(asset.headers.get('Cache-Control'), 'no-store');
    }
    assert.match(await (await request('/today.js')).text(), /<form method="post"/);
    const exportResponse = await request('/api/export', 'GET', undefined, { Authorization: 'Basic ' + btoa('planner:' + secret) });
    assert.equal(exportResponse.status, 401);
    assert.equal(exportResponse.headers.has('WWW-Authenticate'), false);
    assert.equal((await request('/api/tasks', 'POST', task)).status, 401);
    assert.equal((await signIn({ password: 'wrong' })).status, 401);
    assert.equal((await signIn({ username: 'other' })).status, 401);
    assert.equal((await signIn({}, otherOrigin)).status, 403);
    const { call } = await browser();
    assert.equal((await call('/')).headers.get('Cache-Control'), 'no-store');
    assert.equal((await call('/api/sections', 'POST', { name: 'Работа', color: 'blue' }, otherOrigin)).status, 403);
  });

  test(runtime + ' renames and deletes sections without losing entries or steps', async t => {
    const { call } = await fixture(t, useWorker).browser();
    const state = async () => (await call('/api/state')).json();
    for (const name of ['Работа', 'Дом']) {
      assert.equal((await call('/api/sections', 'POST', { name, color: 'blue' })).status, 201);
    }
    const { sections } = await state();
    const sectionId = sections.find(s => s.name === 'Работа').id;
    const other = sections.find(s => s.id !== sectionId);
    const path = '/api/sections/' + sectionId;
    for (const entry of [{ ...task, sectionId }, { ...task, kind: 'event', sectionId }, { ...task, sectionId: other.id }]) {
      assert.equal((await call('/api/tasks', 'POST', entry)).status, 201);
    }
    const renamed = { name: 'Проекты', color: 'green' };
    assert.equal((await call(path, 'PUT', renamed)).status, 200);
    const before = await state();
    assert.deepEqual(before.sections.find(s => s.id === sectionId), { ...renamed, id: sectionId });
    assert.equal((await call(path, 'DELETE', {})).status, 200);
    const after = await state();
    assert.deepEqual(after.sections, [other]);
    assert.equal(after.tasks.length, 3);
    for (const entry of before.tasks) {
      const expected = entry.sectionId === sectionId
        ? { ...entry, sectionId: null, revision: entry.revision + 1 } : entry;
      assert.deepEqual(after.tasks.find(row => row.id === entry.id), expected);
    }
    assert.equal((await call(path, 'DELETE', {})).status, 404);
  });

  test(runtime + ' persists sections, tasks, events and detects stale edits', async t => {
    const { call } = await fixture(t, useWorker).browser();
    assert.equal((await call('/api/sections', 'POST', { name: 'Работа', color: 'blue' })).status, 201);
    const initial = await (await call('/api/state')).json();
    const [{ id: sectionId }] = initial.sections;
    assert.equal((await call('/api/tasks', 'POST', { ...task, planned: '2026-02-30', sectionId })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', { ...task, sectionId: crypto.randomUUID() })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', { ...task, sectionId })).status, 201);
    assert.equal((await call('/api/tasks', 'POST', { ...task, kind: 'event', planned: '', time: '', endTime: '', sectionId: null })).status, 400);
    assert.equal((await call('/api/tasks', 'POST', { ...task, kind: 'event', sectionId: null })).status, 201);
    const exported = await (await call('/api/export')).json();
    let event = exported.tasks.find(item => item.kind === 'event');
    for (const done of [true, false]) {
      assert.equal((await call('/api/tasks/' + event.id, 'PUT', { ...event, done })).status, 200);
      event = (await (await call('/api/state')).json()).tasks.find(item => item.kind === 'event');
      assert.equal(event.done, done);
      assert.deepEqual(event.steps, task.steps);
    }
    const saved = exported.tasks.find(item => item.kind === 'task');
    assert.deepEqual(saved.steps, task.steps);
    const path = '/api/tasks/' + saved.id;
    assert.equal((await call(path, 'PUT', { ...saved, planned: '2026-11-15' })).status, 200);
    assert.equal((await call(path, 'PUT', saved)).status, 409);
    assert.equal((await call(path, 'DELETE', { revision: 1 })).status, 409);
    assert.equal((await call(path, 'DELETE', { revision: 2 })).status, 200);
    assert.equal((await (await call('/api/state')).json()).tasks.length, 1);
  });

  test(runtime + ' renews a remembered session only on planner visits and expires after 30 idle days', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { browser, db } = fixture(t, useWorker);
    const { cookie, call, token } = await browser({ remember: 'yes' });
    assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Lax; Secure;/);
    assert.equal(expiry(cookie), start + 30 * day);
    const stored = () => db.prepare('SELECT * FROM sessions').get();
    assert.notEqual(stored().token_hash, token);
    assert.equal(stored().signed_in_at, start);
    t.mock.timers.setTime(start + 20 * day);
    assert.equal((await call('/')).status, 200);
    for (const path of ['/style.css', '/app.js', '/api/export', '/api/state']) {
      const response = await call(path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.has('Set-Cookie'), false);
      assert.equal(stored().expires_at, start + 30 * day);
    }
    const renewed = await call('/api/state', 'GET', undefined, visit);
    assert.equal(renewed.status, 200);
    assert.equal(expiry(renewed.headers.get('Set-Cookie')), start + 50 * day);
    assert.equal(stored().expires_at, start + 50 * day);
    t.mock.timers.setTime(start + 50 * day);
    assert.equal((await call('/api/state', 'GET', undefined, visit)).status, 401);
    assert.equal((await call('/api/export')).status, 401);
    assert.match(await (await call('/')).text(), /Войти/);
    const fresh = await browser({ remember: 'yes' });
    assert.equal((await fresh.call('/api/state')).status, 200);
  });

  for (const remember of [true, false]) {
    test(runtime + ' caps continued visits at 180 days (remember=' + remember + ')', async t => {
      t.mock.timers.enable({ apis: ['Date'], now: start });
      const { browser, db } = fixture(t, useWorker);
      const { cookie, call } = await browser(remember ? { remember: 'yes' } : {});
      if (!remember) assert.doesNotMatch(cookie, /Max-Age|Expires/i);
      for (const elapsed of [25, 50, 75, 100, 125, 150, 175, 179]) {
        t.mock.timers.setTime(start + elapsed * day);
        const response = await call('/api/state', 'GET', undefined, visit);
        assert.equal(response.status, 200);
        const expiresAt = start + Math.min(elapsed + 30, 180) * day;
        assert.equal(db.prepare('SELECT expires_at FROM sessions').get().expires_at, expiresAt);
        if (remember) assert.equal(expiry(response.headers.get('Set-Cookie')), expiresAt);
        else assert.equal(response.headers.has('Set-Cookie'), false);
      }
      t.mock.timers.setTime(start + 180 * day);
      assert.equal((await call('/api/state', 'GET', undefined, visit)).status, 401);
    });
  }

  test(runtime + ' keeps the later expiry when tab renewals reach SQL out of order', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    let paused = false;
    const { browser } = fixture(t, useWorker, {
      async beforeQuery(sql) {
        if (!paused && sql.includes('UPDATE sessions')) {
          paused = true;
          waiting.resolve();
          await release.promise;
        }
      }
    });
    const { call } = await browser({ remember: 'yes' });
    t.mock.timers.setTime(start + day);
    const first = call('/api/state', 'GET', undefined, visit);
    await waiting.promise;
    try {
      t.mock.timers.setTime(start + 2 * day);
      const second = await call('/api/state', 'GET', undefined, visit);
      assert.equal(expiry(second.headers.get('Set-Cookie')), start + 32 * day);
    } finally {
      release.resolve();
    }
    assert.equal(expiry((await first).headers.get('Set-Cookie')), start + 32 * day);
  });

  test(runtime + ' revokes just one browser on logout and all sessions on password change', async t => {
    const { browser, setPassword, signIn } = fixture(t, useWorker);
    const first = await browser({ remember: 'yes' });
    const second = await browser();
    const third = await browser({ remember: 'yes' });
    assert.equal((await first.call('/api/logout', 'POST', undefined, otherOrigin)).status, 403);
    assert.equal((await first.call('/api/state')).status, 200);
    const logout = await first.call('/api/logout', 'POST');
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('Set-Cookie'), /^planner_session=;.*Max-Age=0/);
    assert.equal((await first.call('/api/state', 'GET', undefined, visit)).status, 401);
    assert.equal((await first.call('/api/export')).status, 401);
    assert.equal((await second.call('/api/state')).status, 200);
    setPassword(secret + '_changed');
    assert.equal((await second.call('/api/state')).status, 401);
    assert.equal((await third.call('/api/export')).status, 401);
    assert.equal((await signIn({ password: secret })).status, 401);
    const fresh = await browser();
    assert.equal((await fresh.call('/api/state')).status, 200);
  });
}

test('localhost accepts the cookie over HTTP', async t => {
  const { cookie, call } = await fixture(t, false, { baseUrl: 'http://localhost:8787' }).browser({ remember: 'yes' });
  assert.doesNotMatch(cookie, /; Secure/);
  assert.equal((await call('/api/state')).status, 200);
});
