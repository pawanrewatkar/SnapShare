import { platform, type TabInfo } from '@/browser';
import { newId, putCapture } from '@/services/db';
import { getSession } from '@/services/api';
import { uploadCapture } from '@/features/drive/driveService';
import { buildFilename, getSettings } from '@/services/settings';
import { cssRectToImageRect, planOutputSize, planScrollPositions } from '@/features/screenshot/stitch';
import { blobToBitmap, canvasToPng, createCanvas, cropBitmap, dataUrlToBlob } from '@/utils/image';
import type { CaptureMode, CaptureResult, PageMetrics, Rect } from '@/types/messages';

/** captureVisibleTab is limited to 2 calls/second by Chrome; keep a safety margin. */
const CAPTURE_INTERVAL_MS = 550;
let lastCaptureAt = 0;
let busy = false;
/** Region capture: the screenshot is taken *before* the overlay appears ("frozen"), so pop-ups, drawers and
 * menus that the overlay or a click would close are still in the image. Kept in memory only. */
let pendingRegion: { tab: TabInfo; frozen?: string } | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function throttledCapture(windowId: number): Promise<string> {
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  try {
    return await platform.captureVisibleTab(windowId);
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(msg)) {
      await sleep(1000);
      return platform.captureVisibleTab(windowId);
    }
    throw e;
  } finally {
    lastCaptureAt = Date.now();
  }
}

export function explainCaptureError(e: unknown, url?: string): string {
  const msg = String((e as Error)?.message ?? e);
  if (url && /^(chrome|edge|about|chrome-extension|devtools):/.test(url)) return 'Chrome does not allow capturing browser internal pages. Open a regular web page and try again.';
  if (url && /chromewebstore\.google\.com|chrome\.google\.com\/webstore/.test(url)) return 'Chrome does not allow extensions to capture the Chrome Web Store.';
  if (/activeTab|permission|Cannot access|cannot be scripted/i.test(msg)) return 'SnapShare does not have permission for this page. Click the SnapShare icon on the page and try again.';
  return msg || 'Capture failed';
}

async function saveScreenshot(blob: Blob, width: number, height: number, tab: TabInfo): Promise<string> {
  const settings = await getSettings();
  const id = newId();
  await putCapture({
    id,
    kind: 'screenshot',
    blob,
    mimeType: 'image/png',
    filename: buildFilename(settings.filenamePattern, { title: tab.title, kind: 'screenshot' }),
    size: blob.size,
    width,
    height,
    durationMs: null,
    createdAt: Date.now(),
    parentId: null,
    sourceUrl: tab.url ?? null,
    sourceTitle: tab.title ?? null,
    cloud: null,
  });
  return id;
}

/**
 * Every capture/recording is saved to the user's Drive (SnapShare/Screenshots or /Videos) automatically.
 * Failures are non-fatal: the capture stays on this device, the badge shows "!" and the gallery offers a retry.
 */
export async function maybeAutoUpload(captureId: string) {
  if (!(await getSession())) return;
  try {
    await uploadCapture(captureId);
    await platform.storage.local.remove('lastAutoUploadError');
  } catch (e) {
    if ((e as Error).name === 'CaptureDeletedError') return; // user deleted it; nothing to report
    await platform.storage.local.set('lastAutoUploadError', { captureId, message: (e as Error).message, at: Date.now() });
    await platform.setBadge('!', '#d97706').catch(() => undefined);
    await chrome.action.setTitle({ title: `SnapShare — Drive upload failed: ${(e as Error).message}. Open the Gallery to retry.` }).catch(() => undefined);
  }
}

/** SnapShare can only be used after Google sign-in (captures must be saved to Drive). */
export async function requireSignIn(): Promise<void> {
  if (await getSession()) return;
  await platform.openExtensionPage('settings.html?signin=1');
  throw new Error('Please sign in with Google first — SnapShare saves your captures to your Google Drive.');
}

async function afterCapture(captureId: string) {
  void maybeAutoUpload(captureId);
  const settings = await getSettings();
  if (settings.openEditorAfterCapture) await platform.openExtensionPage(`editor.html?id=${encodeURIComponent(captureId)}`);
  else await platform.openExtensionPage(`gallery.html?highlight=${encodeURIComponent(captureId)}`, { active: false });
}

type SplitTab = chrome.tabs.Tab & { splitViewId?: number };
const inSplit = (t?: SplitTab | null) => !!t && t.splitViewId !== undefined && t.splitViewId !== -1;

/**
 * True when the browser window is currently showing a Chrome split view (Chrome 140+ `tab.splitViewId`).
 * Chrome doesn't always report a split pane as `active`, so a window whose visible tabs are split
 * panes (or that reports no active tab while it has split tabs) counts as split.
 */
export async function splitViewShown(tabId?: number): Promise<boolean> {
  try {
    const tab = tabId !== undefined ? ((await chrome.tabs.get(tabId)) as SplitTab) : null;
    if (inSplit(tab)) return true;
    const tabs = (await chrome.tabs.query(tab ? { windowId: tab.windowId } : { lastFocusedWindow: true })) as SplitTab[];
    if (tabs.filter((t) => inSplit(t)).length < 2) return false;
    const active = tabs.find((t) => t.active);
    return !active || inSplit(active);
  } catch {
    return false;
  }
}

/**
 * Opens the recorder page in its own small window (not a tab), so the window being captured
 * — e.g. a split view — stays visible and is listed in Chrome's picker under its real title.
 */
export async function openRecorderWindow(query: Record<string, string>): Promise<number> {
  const win = await chrome.windows.create({ url: chrome.runtime.getURL(`recorder.html?${new URLSearchParams(query)}`), type: 'popup', width: 780, height: 640, focused: true }); // wide enough for Chrome's 3-column picker
  const tabId = win?.tabs?.[0]?.id;
  if (tabId === undefined) throw new Error('Could not open the SnapShare recorder window');
  return tabId;
}

/** A screen/window screenshot was saved by the recorder window: upload it to Drive and open the editor. */
export async function screenCaptured(captureId: string): Promise<void> {
  await afterCapture(captureId);
}

async function captureVisible(tab: TabInfo): Promise<CaptureResult> {
  const dataUrl = await throttledCapture(tab.windowId);
  const blob = await dataUrlToBlob(dataUrl);
  const bmp = await blobToBitmap(blob);
  const id = await saveScreenshot(blob, bmp.width, bmp.height, tab);
  bmp.close();
  await afterCapture(id);
  return { ok: true, captureId: id };
}

async function startRegion(tab: TabInfo): Promise<CaptureResult> {
  // Freeze the page as it looks right now (open pop-up, cart drawer, menu…) before touching it.
  const frozen = await throttledCapture(tab.windowId);
  await platform.injectContentScript(tab.id);
  pendingRegion = { tab, frozen };
  await platform.storage.session.set('pendingRegion', tab);
  await platform.sendToTab(tab.id, { type: 'region:select', frozen });
  return { ok: true };
}

/** Called when the content script reports the user's selection (or cancellation). */
export async function completeRegion(rect: Rect | null, viewportWidth: number, senderTabId?: number): Promise<CaptureResult> {
  const tab = pendingRegion?.tab ?? (await platform.storage.session.get<TabInfo>('pendingRegion')) ?? null;
  const frozen = pendingRegion?.tab.id === tab?.id ? pendingRegion?.frozen : undefined;
  pendingRegion = null;
  await platform.storage.session.remove('pendingRegion');
  if (!tab || (senderTabId !== undefined && senderTabId !== tab.id)) return { ok: false, error: 'No region capture in progress' };
  if (!rect) return { ok: false, error: 'cancelled' };
  // Use the frozen screenshot; only if the service worker restarted meanwhile, capture the page live.
  const dataUrl = frozen ?? (await throttledCapture(tab.windowId));
  const full = await blobToBitmap(await dataUrlToBlob(dataUrl));
  const r = cssRectToImageRect(rect, viewportWidth, full.width, full.height);
  if (r.width < 1 || r.height < 1) {
    full.close();
    return { ok: false, error: 'Selected area is empty' };
  }
  const blob = await cropBitmap(full, r.x, r.y, r.width, r.height);
  full.close();
  const id = await saveScreenshot(blob, r.width, r.height, tab);
  await afterCapture(id);
  return { ok: true, captureId: id };
}

type FullMetrics = PageMetrics & { clip: Rect; innerWidth: number };

async function captureFullPage(tab: TabInfo): Promise<CaptureResult> {
  const settings = await getSettings();
  await platform.injectContentScript(tab.id);
  const send = <T>(m: unknown) => platform.sendToTab<T>(tab.id, m);
  await send({ type: 'page:progress', label: 'Preparing page (loading lazy content)…', progress: null });
  let m = await send<FullMetrics>({ type: 'page:prepare', hideFixed: settings.hideFixedElementsOnFullPage });
  try {
    m = await send<FullMetrics>({ type: 'page:metrics' });
    const { positions, truncated } = planScrollPositions(m.scrollHeight, m.viewportHeight);
    let out: OffscreenCanvas | null = null;
    let ctx: OffscreenCanvasRenderingContext2D | null = null;
    let scale = 1;
    let imgScale = 1;
    let coveredUntil = 0;
    for (let i = 0; i < positions.length; i++) {
      await send({ type: 'page:progress', label: `Capturing full page ${i + 1}/${positions.length}`, progress: i / positions.length });
      const { y } = await send<{ y: number }>({ type: 'page:scrollTo', y: positions[i] });
      const bmp = await blobToBitmap(await dataUrlToBlob(await throttledCapture(tab.windowId)));
      if (!out) {
        imgScale = bmp.width / m.innerWidth; // device pixels per CSS px actually captured
        const plan = planOutputSize(m.clip.width, m.scrollHeight, imgScale);
        scale = plan.scale;
        out = createCanvas(plan.width, plan.height);
        ctx = out.getContext('2d');
        if (!ctx) throw new Error('Canvas not supported');
      }
      // Draw only the not-yet-covered part of this frame to avoid duplicating content.
      const frameTop = y;
      const frameBottom = y + m.viewportHeight;
      const drawFrom = Math.max(frameTop, coveredUntil);
      if (drawFrom < frameBottom) {
        const srcY = (m.clip.y + (drawFrom - frameTop)) * imgScale;
        const srcH = (frameBottom - drawFrom) * imgScale;
        ctx!.drawImage(bmp, m.clip.x * imgScale, srcY, m.clip.width * imgScale, srcH, 0, drawFrom * scale, m.clip.width * scale, (frameBottom - drawFrom) * scale);
        coveredUntil = frameBottom;
      }
      bmp.close();
    }
    await send({ type: 'page:progress', label: 'Stitching image…', progress: 1 });
    // Trim to actual covered height (pages can shrink while scrolling).
    let final = out!;
    const coveredPx = Math.min(final.height, Math.floor(coveredUntil * scale));
    if (coveredPx > 0 && coveredPx < final.height) {
      const trimmed = createCanvas(final.width, coveredPx);
      trimmed.getContext('2d')!.drawImage(final, 0, 0);
      final = trimmed;
    }
    const blob = await canvasToPng(final);
    const id = await saveScreenshot(blob, final.width, final.height, tab);
    await send({ type: 'page:restore' });
    await afterCapture(id);
    return { ok: true, captureId: id, error: truncated ? 'Page was very long; capture was truncated.' : undefined };
  } catch (e) {
    await send({ type: 'page:restore' }).catch(() => undefined);
    throw e;
  }
}

async function captureScreen(split?: 'visible' | 'region'): Promise<CaptureResult> {
  // getDisplayMedia needs a visible document with the browser picker; the recorder window hosts it.
  // Opens Chrome's window/screen picker straight away (no instruction page). Window capture includes
  // DevTools when it's docked, which a tab capture never can.
  await openRecorderWindow({ action: 'screenshot', auto: '1', ...(split ? { split: split } : {}) });
  return { ok: true };
}

/** Tabs whose DevTools (Inspect) is open, reported by devtools.html through a port per DevTools window. */
const workerStartedAt = Date.now();
const inspectedTabs = new Map<number, number>(); // tabId → open DevTools count
chrome.runtime.onConnect.addListener((port) => {
  const m = /^devtools:(\d+)$/.exec(port.name);
  if (!m || port.sender?.id !== chrome.runtime.id) return;
  const tabId = Number(m[1]);
  inspectedTabs.set(tabId, (inspectedTabs.get(tabId) ?? 0) + 1);
  port.onDisconnect.addListener(() => {
    const n = (inspectedTabs.get(tabId) ?? 1) - 1;
    if (n > 0) inspectedTabs.set(tabId, n);
    else inspectedTabs.delete(tabId);
  });
});

/** True when DevTools is open for the tab (or, with no tab known, for any tab — e.g. an undocked DevTools window has focus). */
async function devToolsOpen(tabId?: number): Promise<boolean> {
  // Service worker just woke up: give open DevTools pages a moment to reconnect.
  if (inspectedTabs.size === 0 && Date.now() - workerStartedAt < 2000) await sleep(400);
  if (tabId !== undefined) return inspectedTabs.has(tabId);
  const active = await platform.getActiveTab();
  return active ? inspectedTabs.has(active.id) : inspectedTabs.size > 0;
}

export async function runCapture(mode: CaptureMode, tabId?: number): Promise<CaptureResult> {
  if (busy && mode !== 'screen') return { ok: false, error: 'Another capture is in progress' };
  // DevTools open: a tab screenshot never contains it, so capture the Chrome window instead
  // (Chrome's picker → Window), giving page + Inspect panel in one image.
  if ((mode === 'visible' || mode === 'region') && (await devToolsOpen(tabId))) {
    await openRecorderWindow({ action: 'screenshot', split: mode, src: 'devtools', auto: '1' });
    return { ok: true };
  }
  // Split view: one tab can't show both panes. The recorder window opens Chrome's window picker
  // by itself (desktopCapture can't be called from the service worker without a target tab).
  if ((mode === 'visible' || mode === 'region') && (await splitViewShown(tabId))) {
    await openRecorderWindow({ action: 'screenshot', split: mode, auto: '1' });
    return { ok: true };
  }
  const tab = mode === 'screen' ? null : tabId !== undefined ? await platform.getTab(tabId) : await platform.getActiveTab();
  if (mode !== 'screen' && !tab) return { ok: false, error: 'No active tab to capture' };
  busy = true;
  try {
    // captureVisibleTab always captures the window's *active* tab, so make sure that's the target.
    if (tab && tabId !== undefined) {
      await platform.focusTab(tab.id);
      await sleep(150);
    }
    switch (mode) {
      case 'visible':
        return await captureVisible(tab!);
      case 'region':
        return await startRegion(tab!);
      case 'fullpage':
        return await captureFullPage(tab!);
      case 'screen':
        return await captureScreen();
    }
  } catch (e) {
    return { ok: false, error: explainCaptureError(e, tab?.url) };
  } finally {
    busy = false;
  }
}
