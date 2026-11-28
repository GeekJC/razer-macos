import { systemPreferences } from 'electron';
import fs from 'fs';

/**
 * Small reference counted wrapper around iohook.
 *
 * Several software effects (ripple, layered...) need global key events at the
 * same time. iohook can only be started once, so instead of every animation
 * starting/stopping the hook we register listeners here and start the hook
 * while at least one listener is interested in key events.
 *
 * On macOS the hook needs Accessibility permission. If it is missing we ask
 * macOS to show the permission prompt and retry in the background, so the
 * user does not have to select the effect again after granting access.
 */
let ioHook = null;
let hookStarted = false;
let listenerCount = 0;
let permissionTimer = null;
let permissionPrompted = false;
const listeners = new Set();

export function debugLog(message) {
  try {
    fs.appendFileSync(
      '/tmp/razer-layered.log',
      new Date().toISOString() + ' ' + message + '\n',
    );
  } catch (error) {
    // logging must never break the effect
  }
}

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

export function isAccessibilityTrusted() {
  if (process.platform !== 'darwin') {
    return true;
  }
  try {
    return systemPreferences.isTrustedAccessibilityClient(false);
  } catch (error) {
    debugLog('could not query accessibility status: ' + error);
    return false;
  }
}

export function requestAccessibility() {
  if (process.platform !== 'darwin') {
    return true;
  }
  try {
    return systemPreferences.isTrustedAccessibilityClient(true);
  } catch (error) {
    debugLog('could not request accessibility: ' + error);
    return false;
  }
}

export function isKeyHookRunning() {
  return hookStarted;
}

function startHook() {
  if (hookStarted || listenerCount === 0) {
    return;
  }

  if (!isAccessibilityTrusted()) {
    if (!permissionPrompted) {
      permissionPrompted = true;
      requestAccessibility();
      debugLog('accessibility not granted, prompt requested');
    }
    if (permissionTimer == null) {
      permissionTimer = setInterval(() => {
        if (isAccessibilityTrusted()) {
          clearInterval(permissionTimer);
          permissionTimer = null;
          debugLog('accessibility granted, starting hook');
          startHook();
        }
      }, 2000);
      if (permissionTimer.unref != null) {
        permissionTimer.unref();
      }
    }
    return;
  }

  try {
    getHook().start();
    hookStarted = true;
    debugLog('keyboard hook started');
  } catch (error) {
    debugLog('keyboard hook failed to start: ' + error);
    console.error(
      'Could not start the global keyboard hook. ' +
        'Please allow "Razer macOS" access in System Settings > Privacy & Security > Accessibility.',
      error,
    );
  }
}

/**
 * Register a keydown listener. Returns a function which removes it again.
 */
export function addKeyDownListener(listener) {
  getHook();
  listeners.add(listener);
  listenerCount++;
  startHook();

  let removed = false;
  return () => {
    if (removed) {
      return;
    }
    removed = true;
    listeners.delete(listener);
    listenerCount--;

    if (listenerCount === 0) {
      if (permissionTimer != null) {
        clearInterval(permissionTimer);
        permissionTimer = null;
      }
      if (hookStarted) {
        try {
          getHook().stop();
        } catch (error) {
          debugLog('could not stop hook: ' + error);
        }
        hookStarted = false;
      }
    }
  };
}
