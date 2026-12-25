import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboard, greeting, matchesTitle } from '../public/today.js';

const today = '2026-12-18';
const tomorrow = '2026-12-19';
const task = { id: 'a', title: 'Отчёт', kind: 'task', planned: today, done: true, sectionId: 'work' };
const event = { ...task, id: 'b', kind: 'event', time: '10:00', endTime: '11:00' };
const day = items => dashboard(items, today, today, '10:30');

test('empty day excludes events and undated tasks', () => {
  const data = day([event, { ...task, planned: '' }]);
  assert.equal(data.total, 0);
  assert.equal(data.percent, null);
  assert.deepEqual(data.tasks, []);
});

test('count saved occurrences once and ignore nested steps', () => {
  const first = { ...task, steps: [{ done: true }], repeat: 'daily', successorId: 'next' };
  const next = { ...task, id: 'next', planned: tomorrow, done: false };
  const records = [first, next, first, event];
  assert.equal(day(records).total, 1);
  assert.equal(day(records).percent, 100);
  assert.equal(dashboard(records, tomorrow, today, '10:30').percent, 0);
});

test('title search trims and folds case without filtering the dashboard', () => {
  const other = { ...task, id: 'd', title: 'Звонок', sectionId: 'personal', notes: 'отчёт', done: false };
  const items = [task, { ...task, id: 'c', done: false }, other];
  const query = ' ОТЧЁТ ';
  assert.deepEqual(items.filter(item => matchesTitle(item, query)), items.slice(0, 2));
  const data = dashboard(items, today, today, '10:30', query);
  assert.deepEqual(data.tasks, items.slice(1));
  assert.deepEqual([...data.markers.get(today)], ['work', 'personal']);
  assert.equal(data.done, 1);
  assert.equal(data.total, 3);
  assert.equal(data.percent, 33);
});

test('completed tasks leave the list but count toward progress, events stay visible', () => {
  const closed = day([task, event]);
  assert.equal(closed.markers.size, 0);
  assert.deepEqual(closed.tasks, []);
  assert.equal(closed.done, 1);
  assert.equal(closed.total, 1);
  assert.deepEqual(closed.events, [event]);
  assert.equal(closed.percent, 100);
  const openTask = { ...task, done: false };
  const reopened = day([openTask, { ...event, done: false, sectionId: 'home' }]);
  assert.deepEqual(reopened.tasks, [openTask]);
  assert.deepEqual([...reopened.markers.get(today)], ['work', 'home']);
  assert.equal(reopened.percent, 0);
});

test('past day does not double-list its own overdue records', () => {
  const past = { ...task, id: 'past', planned: '2026-12-17', done: false };
  const items = [past, { ...task, planned: past.planned }, event];
  assert.deepEqual(day(items).overdue, [past]);
  assert.deepEqual(dashboard(items, past.planned, today, '10:30').overdue, []);
});

test('today shows ongoing and upcoming events, other dates show the selected schedule', () => {
  const past = { ...event, id: 'past', time: '08:00', endTime: '09:00' };
  const future = { ...event, id: 'future', planned: tomorrow };
  const records = [past, event, future];
  assert.deepEqual(day(records).events, [event]);
  assert.deepEqual(dashboard(records, tomorrow, today, '23:00').events, [future]);
  assert.deepEqual(dashboard(records, today, tomorrow, '23:00').events, [past, event]);
});

test('local greeting covers all four parts of the day', () => {
  assert.deepEqual([0, 5, 12, 18, 23].map(greeting),
    ['Доброй ночи, RSA!', 'Доброе утро, RSA!', 'Добрый день, RSA!', 'Добрый вечер, RSA!', 'Доброй ночи, RSA!']);
});

test('overdue contains only open tasks planned before the local day', () => {
  const past = { ...task, planned: '2026-12-17', done: false };
  assert.deepEqual(day([
    past, { ...past, id: 'done', done: true },
    { ...past, id: 'undated', planned: '' },
    { ...past, id: 'today', planned: today },
    { ...past, id: 'future', planned: tomorrow },
    { ...past, id: 'meeting', kind: 'event', time: '09:00' },
    { ...past, id: 'event', kind: 'event' }
  ]).overdue, [past]);
});
