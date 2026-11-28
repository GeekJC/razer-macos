/**
 * Small reference counted wrapper around iohook.
 *
 * Several software effects (ripple, layered...) need global key events at the
 * same time. iohook can only be started once, so instead of every animation
 * starting/stopping the hook we register listeners here and start the hook
 * while at least one listener is interested in key events.
 */
let ioHook = null;
let hookStarted = false;
let listenerCount = 0;
const listeners = new Set();

function getHook() {
  if (ioHook == null) {
    ioHook = require('iohook');
    ioHook.on('keydown', (event) => {
      listeners.forEach((listener) => {
        try {
          listener(event);
        } catch (error) {
          console.error('Error while handling key event', error);
        }
      });
    });
  }
  return ioHook;
}

/**
 * Register a keydown listener. Returns a function which removes it again.
 */
export function addKeyDownListener(listener) {
  const hook = getHook();
  listeners.add(listener);
  listenerCount++;

  if (!hookStarted) {
    try {
      hook.start();
      hookStarted = true;
    } catch (error) {
      console.error(
        'Could not start the global keyboard hook. ' +
          'Please allow "Razer macOS" access in System Settings > Privacy & Security > Accessibility.',
        error,
      );
    }
  }

  let removed = false;
  return () => {
    if (removed) {
      return;
    }
    removed = true;
    listeners.delete(listener);
    listenerCount--;

    if (listenerCount === 0 && hookStarted) {
      try {
        hook.stop();
      } catch (error) {
        console.error('Could not stop the global keyboard hook', error);
      }
      hookStarted = false;
    }
  };
}
