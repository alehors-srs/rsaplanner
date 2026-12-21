import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindTaskTaps } from '../public/task-touch.js';

function fixture() {
  const form = new EventTarget();
  let activations = 0;
  const button = {
    closest: () => button,
    matches: () => false,
    click: () => activations++
  };
  form.contains = () => true;
  form.ownerDocument = { elementFromPoint: () => button };
  bindTaskTaps(form);

  const finger = { identifier: 1, clientX: 40, clientY: 30 };
  function send(type, overrides = {}) {
    const event = new Event(type, { cancelable: true });
    Object.defineProperty(event, 'target', { value: button });
    Object.assign(event, {
      touches: type === 'touchend' ? [] : [finger],
      changedTouches: [finger]
    }, overrides);
    form.dispatchEvent(event);
    return event;
  }
  return { button, form, send, finger, count: () => activations };
}

test('each short tap activates once and suppresses the compatibility click', () => {
  const { send, count } = fixture();
  for (let i = 1; i <= 2; i++) {
    assert.equal(send('touchstart').defaultPrevented, false);
    assert.equal(send('touchend').defaultPrevented, true);
    assert.equal(send('touchend').defaultPrevented, false);
    assert.equal(count(), i);
  }
});

test('cancelled gestures and drags returning to their origin do not activate', () => {
  const { send, count, finger } = fixture();
  for (const type of ['touchcancel', 'pointercancel', 'contextmenu']) {
    send('touchstart');
    send(type);
    send('touchend');
  }
  send('touchstart');
  send('touchmove', { touches: [{ ...finger, clientX: 80 }] });
  send('touchend');
  send('touchstart', { touches: [finger, { ...finger, identifier: 2 }] });
  send('touchend');
  assert.equal(count(), 0);
});

test('ignore disabled controls, different fingers and releases outside the button', () => {
  const { send, button, form, finger, count } = fixture();
  send('touchstart');
  send('touchend', { changedTouches: [{ ...finger, identifier: 3 }] });
  send('touchstart');
  button.disabled = true;
  send('touchend');
  button.disabled = false;
  send('touchstart');
  form.ownerDocument.elementFromPoint = () => null;
  send('touchend');
  assert.equal(count(), 0);
});
