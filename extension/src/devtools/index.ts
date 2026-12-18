/**
 * Loaded by Chrome inside every DevTools (Inspect) window. It adds no panel; it only tells the service
 * worker which tab is being inspected, so screenshots of that tab can include the DevTools panel.
 * The port closes when DevTools closes; if the service worker restarts, reconnect.
 */
const tabId = chrome.devtools.inspectedWindow.tabId;

function connect() {
  try {
    const port = chrome.runtime.connect({ name: `devtools:${tabId}` });
    port.onDisconnect.addListener(() => setTimeout(connect, 500));
  } catch {
    setTimeout(connect, 2000); // extension reloading
  }
}

if (typeof tabId === 'number') connect();
