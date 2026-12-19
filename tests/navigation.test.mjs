import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialNavigation, syncNavigation } from '../public/today.js';

function control(view) {
  return {
    dataset: { view },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; }
  };
}

test('each load starts on Today with month mode, regardless of the previous session', () => {
  const session = initialNavigation();
  session.view = 'calendar';
  session.mode = 'week';
  assert.deepEqual(initialNavigation(), { view: 'today', mode: 'month' });
});

test('rapid changes and refreshes leave one current item per navigation group', () => {
  const main = ['today', 'calendar', 'all', undefined].map(control);
  const menu = ['work', 'home'].map(control);
  const shortcuts = ['work', 'home'].map(control);
  const controls = [...main, ...menu, ...shortcuts];
  const current = group => group.filter(item => item['aria-current'] === 'page');
  for (const view of ['today', 'calendar', 'today', 'all', 'work', 'work', 'home', 'calendar']) {
    const section = menu.find(item => item.dataset.view === view);
    syncNavigation(controls, view, section);
    assert.deepEqual(current(main), [section ? main[3] : main.find(item => item.dataset.view === view)]);
    for (const group of [menu, shortcuts]) {
      assert.deepEqual(current(group).map(item => item.dataset.view), section ? [view] : []);
    }
  }
});
