// After text selection, iOS can finish a tap without sending a click.
// Delegate to the form so dynamically added steps use the same activation path.
export function bindTaskTaps(form) {
  let tap;

  function cancel() {
    tap = null;
  }

  function controlAt(element) {
    return element?.closest('button, .step-toggle');
  }

  function moved(point) {
    return point.identifier !== tap.id ||
      Math.hypot(point.clientX - tap.x, point.clientY - tap.y) > 10;
  }

  form.addEventListener('touchstart', event => {
    cancel();
    const control = controlAt(event.target);
    if (!control || event.touches.length !== 1 || event.defaultPrevented) return;
    const point = event.touches[0];
    tap = { control, id: point.identifier, x: point.clientX, y: point.clientY, start: event.timeStamp };
  }, { passive: true });

  form.addEventListener('touchmove', event => {
    if (tap && (event.touches.length !== 1 || moved(event.touches[0]))) cancel();
  }, { passive: true });

  form.addEventListener('touchcancel', cancel);
  form.addEventListener('pointercancel', cancel);
  form.addEventListener('contextmenu', cancel);

  form.addEventListener('touchend', event => {
    const point = event.changedTouches[0];
    if (!tap || !point || event.touches.length || event.changedTouches.length !== 1 ||
        moved(point) || event.timeStamp - tap.start > 500 || !event.cancelable || event.defaultPrevented) {
      cancel();
      return;
    }
    const { control } = tap;
    cancel();
    // Touch events keep the original target even when the finger leaves it.
    const end = form.ownerDocument.elementFromPoint(point.clientX, point.clientY);
    if (controlAt(end) !== control || !form.contains(control)) return;
    const action = control.matches('.step-toggle') ? control.control : control;
    if (!action || action.disabled) return;

    // Suppress the browser's compatibility click before activating exactly once.
    // Stay inside the gesture so iOS can focus the new step and open the keyboard.
    event.preventDefault();
    action.click();
  }, { passive: false });
}
