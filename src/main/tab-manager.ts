/**
 * Tab Manager - Multi-tab browsing via BrowserView
 *
 * Each tab is a separate BrowserView overlaid on the main BrowserWindow.
 * The renderer process displays browser chrome (tab bar, address bar, status bar)
 * and the active tab's BrowserView is positioned to fill the remaining space.
 *
 * Security:
 * - Tab BrowserViews have no preload script (no access to volary API)
 * - contextIsolation: true, nodeIntegration: false, sandbox: true
 * - New window requests (target="_blank") open as new tabs, not new windows
 *
 * @module tab-manager
 */

import { BrowserView, BrowserWindow } from 'electron';
import { randomUUID } from 'crypto';
import { TabState, TabCreateOptions, TabResult, TabUpdateEvent, ILogger } from './types';
import { LoggerFactory } from './utils/logger';
import { validateAndNormalizeUrl, isSafeWebUrl } from './utils/url-validator';
import { getSetting } from '../../core/storage/repositories/settings';
import { attachContextMenu } from './context-menu';
import type { ContentScriptInjector } from './extensions/content-script-injector';
import type { ForceDarkMode } from './privacy/force-dark-mode';
import type { ColorblindMode } from './privacy/colorblind-mode';
import type { FingerprintResistance } from './privacy/fingerprint-resistance';
import type { CookieManager } from './privacy/cookie-manager';
import type { TranslationManager } from './translation/translation-manager';

/** WebContents.destroy() exists at runtime but is missing from Electron's typings. */
function destroyWebContents(wc: Electron.WebContents): void {
  (wc as unknown as { destroy(): void }).destroy();
}

interface ManagedTab {
  view: BrowserView;
  state: TabState;
}

export class TabManager {
  private logger: ILogger;
  private tabs: Map<string, ManagedTab> = new Map();
  private activeTabId: string | null = null;
  private window: BrowserWindow | null = null;
  private viewBounds: Electron.Rectangle = { x: 0, y: 88, width: 1280, height: 680 };
  private contentLocked = false;
  private contentScriptInjector: ContentScriptInjector | null = null;
  private forceDarkMode: ForceDarkMode | null = null;
  private colorblindMode: ColorblindMode | null = null;
  private fingerprintResistance: FingerprintResistance | null = null;
  private cookieManager: CookieManager | null = null;
  private translationManager: TranslationManager | null = null;
  private onNavigateCallback: ((url: string, title: string) => void) | null = null;

  constructor() {
    this.logger = LoggerFactory.create('TabManager');
  }

  /**
   * Register a callback for navigation events (used by HistoryManager)
   */
  onNavigate(callback: (url: string, title: string) => void): void {
    this.onNavigateCallback = callback;
  }

  setForceDarkMode(darkMode: ForceDarkMode): void {
    this.forceDarkMode = darkMode;
  }

  setColorblindMode(cbMode: ColorblindMode): void {
    this.colorblindMode = cbMode;
  }

  setFingerprintResistance(fp: FingerprintResistance): void {
    this.fingerprintResistance = fp;
  }

  setCookieManager(cm: CookieManager): void {
    this.cookieManager = cm;
  }

  setTranslationManager(tm: TranslationManager): void {
    this.translationManager = tm;
  }

  getTranslationManager(): TranslationManager | null {
    return this.translationManager;
  }

  /**
   * Attach to main BrowserWindow
   */
  setWindow(window: BrowserWindow): void {
    this.window = window;

    window.on('resize', () => {
      this.repositionActiveView();
    });

    // The tab BrowserViews are owned by this window: when it is destroyed
    // their WebContents die with it. On macOS the app keeps running after the
    // last window closes and a Dock click creates a fresh window, so forget
    // the dead window and its tabs here or every later createTab() fails with
    // "No window available" and navigate() dereferences a destroyed view.
    window.once('closed', () => {
      if (this.window !== window) return; // already re-attached elsewhere
      this.detachWindow();
    });

    this.logger.info('TabManager attached to window');
  }

  /**
   * Forget the current window and every tab that lived in it.
   */
  private detachWindow(): void {
    for (const [, tab] of this.tabs) {
      try {
        const wc = tab.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          (wc as any).destroy?.();
        }
      } catch { /* already destroyed */ }
    }
    this.tabs.clear();
    this.activeTabId = null;
    this.window = null;
    this.logger.info('TabManager detached from closed window');
  }

  /**
   * Set the content script injector for extension support
   */
  setContentScriptInjector(injector: ContentScriptInjector): void {
    this.contentScriptInjector = injector;
  }

  /**
   * Create a new tab
   */
  /**
   * Put the cursor in the address bar. Keyboard focus has to move from the
   * tab's BrowserView to the chrome's webContents first, or the renderer's
   * input.focus() does nothing while a page holds focus.
   */
  focusAddressBar(): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.window.webContents.focus();
    this.window.webContents.send('focus-address-bar');
  }

  async createTab(options: TabCreateOptions = {}): Promise<TabResult<{ tabId: string }>> {
    if (!this.window || this.window.isDestroyed()) {
      return { success: false, message: 'No window available' };
    }

    const tabId = randomUUID();
    const url = options.url ? validateAndNormalizeUrl(options.url).url : '';

    const view = new BrowserView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // No preload - tab content must not access volary API
      },
    });

    const state: TabState = {
      id: tabId,
      url,
      title: 'New Tab',
      favicon: '',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isActive: false,
      isAudioPlaying: false,
      isMuted: false,
      isPinned: false,
      createdAt: Date.now(),
    };

    // WebRTC leak prevention: restrict to relay-only connections
    if (getSetting<boolean>('webrtcLeakPrevention', true)) {
      view.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    }

    this.tabs.set(tabId, { view, state });
    this.attachWebContentsListeners(tabId, view);
    attachContextMenu(view, this);

    // Activate this tab if requested (default: yes)
    if (options.active !== false) {
      this.switchTab(tabId);
    }

    // Load URL if provided
    if (url) {
      state.isLoading = true;
      try {
        await view.webContents.loadURL(url);
      } catch (error) {
        this.logger.error('Failed to load URL in new tab', error as Error, { url, tabId });
      }
    }

    this.broadcastTabUpdate();
    this.logger.info('Tab created', { tabId, url });
    return { success: true, message: 'Tab created', data: { tabId } };
  }

  /**
   * Replace every open tab with one blank tab.
   */
  async resetTabs(): Promise<void> {
    const previous = Array.from(this.tabs.keys());
    // Open the blank tab first: closing the last tab closes the window.
    const created = await this.createTab({ active: true });
    if (!created.success) {
      throw new Error(`Could not open a blank tab: ${created.message}`);
    }
    for (const tabId of previous) {
      await this.closeTab(tabId);
    }
  }

  /**
   * Close a tab
   */
  async closeTab(tabId: string): Promise<TabResult> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return { success: false, message: 'Tab not found' };
    }

    const wasActive = tabId === this.activeTabId;

    // Remove view from window
    if (this.window && !this.window.isDestroyed()) {
      this.window.removeBrowserView(tab.view);
    }

    // Destroy the webContents
    const wc = tab.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      destroyWebContents(wc);
    }
    this.tabs.delete(tabId);

    // Auto-delete cookies for this tab's domains
    this.cookieManager?.cleanupTab(tabId).catch(() => {});
    this.translationManager?.onTabClosed(tabId);

    this.logger.info('Tab closed', { tabId });

    // If we closed the active tab, switch to another
    if (wasActive) {
      this.activeTabId = null;
      const remaining = Array.from(this.tabs.keys());
      const last = remaining[remaining.length - 1];
      if (last !== undefined) {
        this.switchTab(last);
      } else {
        // Last tab closed - close the window, like other browsers do.
        // On macOS the app stays in the Dock; 'activate' reopens a window
        // with a fresh tab (see attachMainWindow).
        this.broadcastTabUpdate();
        if (this.window && !this.window.isDestroyed()) {
          this.window.close();
        }
        return { success: true, message: 'Tab closed' };
      }
    }

    this.broadcastTabUpdate();
    return { success: true, message: 'Tab closed' };
  }

  /**
   * Switch to a tab
   */
  switchTab(tabId: string): TabResult {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return { success: false, message: 'Tab not found' };
    }

    if (!this.window || this.window.isDestroyed()) {
      return { success: false, message: 'No window available' };
    }

    // Deactivate current tab
    if (this.activeTabId && this.activeTabId !== tabId) {
      const prevTab = this.tabs.get(this.activeTabId);
      if (prevTab) {
        prevTab.state.isActive = false;
        this.window.removeBrowserView(prevTab.view);
      }
    }

    // Activate new tab
    this.activeTabId = tabId;
    tab.state.isActive = true;
    this.window.addBrowserView(tab.view);
    tab.view.setBounds(this.effectiveBounds());

    this.broadcastTabUpdate();
    this.logger.debug('Switched to tab', { tabId });
    return { success: true, message: 'Switched to tab' };
  }

  /**
   * Update the bounds for tab content area
   */
  updateBounds(bounds: Electron.Rectangle): void {
    this.viewBounds = bounds;
    this.repositionActiveView();
  }

  /**
   * Hide all tab content while the session is locked. Enforced here, in the
   * main process, so a page can never come back on screen (window focus,
   * screen unlock, resume, tab switch, a stale renderer) until the vault is
   * unlocked again.
   */
  setContentLocked(locked: boolean): void {
    if (this.contentLocked === locked) return;
    this.contentLocked = locked;
    this.logger.info(locked ? 'Tab content locked' : 'Tab content unlocked');
    this.repositionActiveView();
  }

  private effectiveBounds(): Electron.Rectangle {
    return this.contentLocked ? { x: 0, y: 0, width: 0, height: 0 } : this.viewBounds;
  }

  // -- Navigation delegation --

  goBack(): void {
    const tab = this.getActiveTab();
    if (tab && tab.view.webContents.canGoBack()) {
      tab.view.webContents.goBack();
    }
  }

  goForward(): void {
    const tab = this.getActiveTab();
    if (tab && tab.view.webContents.canGoForward()) {
      tab.view.webContents.goForward();
    }
  }

  reload(): void {
    const tab = this.getActiveTab();
    const wc = tab?.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.reload();
    }
  }

  stop(): void {
    const tab = this.getActiveTab();
    const wc = tab?.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.stop();
    }
  }

  async navigate(rawInput: string): Promise<TabResult> {
    const tab = this.getActiveTab();
    if (!tab) {
      return { success: false, message: 'No active tab' };
    }

    const { url } = validateAndNormalizeUrl(rawInput);

    try {
      await tab.view.webContents.loadURL(url);
      return { success: true, message: 'Navigation successful' };
    } catch (error) {
      this.logger.error('Navigation failed', error as Error, { url });
      return { success: false, message: (error as Error).message };
    }
  }

  // -- Pin --

  togglePin(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    tab.state.isPinned = !tab.state.isPinned;
    this.broadcastTabUpdate();
    return tab.state.isPinned;
  }

  // -- Reorder --

  reorderTab(tabId: string, newIndex: number): boolean {
    if (!this.tabs.has(tabId)) return false;
    const entries = Array.from(this.tabs.entries());
    const fromIndex = entries.findIndex(([id]) => id === tabId);
    if (fromIndex === -1) return false;

    const clamped = Math.max(0, Math.min(newIndex, entries.length - 1));
    if (clamped === fromIndex) return false;

    const [moved] = entries.splice(fromIndex, 1);
    if (!moved) return false;
    entries.splice(clamped, 0, moved);

    // Rebuild the Map in the new order — Map iteration preserves insertion order,
    // so this is what drives the tab strip's visual order via getAllTabStates().
    this.tabs.clear();
    for (const [id, managed] of entries) {
      this.tabs.set(id, managed);
    }

    this.broadcastTabUpdate();
    return true;
  }

  // -- Audio --

  toggleMute(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    const muted = !tab.view.webContents.isAudioMuted();
    tab.view.webContents.setAudioMuted(muted);
    tab.state.isMuted = muted;
    this.broadcastTabUpdate();
    return muted;
  }

  // -- Zoom --

  zoomIn(): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    const current = tab.view.webContents.getZoomFactor();
    const next = Math.min(current + 0.1, 3);
    tab.view.webContents.setZoomFactor(next);
    return next;
  }

  zoomOut(): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    const current = tab.view.webContents.getZoomFactor();
    const next = Math.max(current - 0.1, 0.3);
    tab.view.webContents.setZoomFactor(next);
    return next;
  }

  zoomReset(): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    tab.view.webContents.setZoomFactor(1);
    return 1;
  }

  getZoom(): number {
    const tab = this.getActiveTab();
    if (!tab) return 1;
    return tab.view.webContents.getZoomFactor();
  }

  // -- State queries --

  getAllTabStates(): TabState[] {
    return Array.from(this.tabs.values()).map(t => ({ ...t.state }));
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getActiveTab(): ManagedTab | undefined {
    if (!this.activeTabId) return undefined;
    return this.tabs.get(this.activeTabId);
  }

  /**
   * Suspend all tab views (e.g. when system sleeps or screen locks).
   * Sets BrowserView bounds to zero so they release rendering resources
   * and pauses background throttling on each webContents.
   */
  suspendAllViews(): void {
    this.logger.info('Suspending all tab views');
    for (const [, tab] of this.tabs) {
      try {
        if (tab.view?.webContents && !tab.view.webContents.isDestroyed()) {
          tab.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
          tab.view.webContents.setBackgroundThrottling(true);
          tab.view.webContents.setFrameRate(1);
        }
      } catch { /* tab already destroyed */ }
    }
  }

  /**
   * Resume all tab views (e.g. when system wakes or screen unlocks).
   * Restores the active tab's bounds and resets frame rates.
   */
  resumeAllViews(): void {
    this.logger.info('Resuming all tab views');
    for (const [, tab] of this.tabs) {
      try {
        if (tab.view?.webContents && !tab.view.webContents.isDestroyed()) {
          tab.view.webContents.setFrameRate(60);
        }
      } catch { /* tab already destroyed */ }
    }
    this.repositionActiveView();
  }

  // -- Cleanup --

  destroy(): void {
    this.logger.info('Destroying TabManager');
    for (const [, tab] of this.tabs) {
      try {
        if (this.window && !this.window.isDestroyed() && tab.view) {
          this.window.removeBrowserView(tab.view);
        }
        if (tab.view?.webContents && !tab.view.webContents.isDestroyed()) {
          destroyWebContents(tab.view.webContents);
        }
      } catch { /* already destroyed */ }
    }
    this.tabs.clear();
    this.activeTabId = null;
    this.window = null;
  }

  // -- Internal --

  private attachWebContentsListeners(tabId: string, view: BrowserView): void {
    const wc = view.webContents;

    wc.on('did-start-loading', () => {
      this.updateTabState(tabId, { isLoading: true });
    });

    wc.on('did-stop-loading', () => {
      this.updateTabState(tabId, { isLoading: false });
    });

    wc.on('did-navigate', (_event, url) => {
      // A hostile page (e.g. an anti-bot challenge redirect) can tear the
      // WebContents down at the same instant this event fires. Calling into a
      // destroyed WebContents below — canGoBack()/getTitle() or, worse, the
      // insertCSS()/executeJavaScript() injections — can trip an internal
      // Electron CHECK and abort the whole browser process (SIGTRAP). The
      // .catch() handlers only catch JS promise rejections, not that native
      // abort, so guard the entire handler up front.
      if (wc.isDestroyed()) return;
      this.updateTabState(tabId, {
        url,
        canGoBack: wc.canGoBack(),
        canGoForward: wc.canGoForward(),
      });

      // Record history visit
      if (this.onNavigateCallback) {
        const title = wc.getTitle() || '';
        this.onNavigateCallback(url, title);
      }

      // Track domain for cookie cleanup on tab close
      this.cookieManager?.trackDomain(tabId, url);

      // A new document replaced any translated text
      this.translationManager?.onNavigated(tabId, url);

      // Inject force dark mode CSS
      if (this.forceDarkMode?.isEnabled()) {
        wc.insertCSS(this.forceDarkMode.getCSS()).catch(() => {});
      }

      // Inject colorblind mode filter
      if (this.colorblindMode?.getMode() !== 'off') {
        const css = this.colorblindMode!.getCSS();
        const svg = this.colorblindMode!.getSVGFilter();
        if (css) wc.insertCSS(css).catch(() => {});
        if (svg) {
          wc.executeJavaScript(`
            if (!document.getElementById('volary-cb-svg')) {
              const div = document.createElement('div');
              div.id = 'volary-cb-svg';
              div.innerHTML = ${JSON.stringify('PLACEHOLDER')};
              document.body.appendChild(div);
            }
          `.replace('PLACEHOLDER', JSON.stringify(svg).slice(1, -1))).catch(() => {});
        }
      }

      // Inject fingerprint resistance script
      if (this.fingerprintResistance?.isEnabled()) {
        wc.executeJavaScript(this.fingerprintResistance.getScript()).catch(() => {});
      }

      // Inject content scripts for matching extensions
      if (this.contentScriptInjector) {
        this.contentScriptInjector.injectForUrl(wc, url).catch((error) => {
          this.logger.error('Content script injection failed', error as Error, { url });
        });
      }
    });

    wc.on('did-finish-load', () => {
      if (wc.isDestroyed() || !this.translationManager) return;
      const url = wc.getURL();
      this.translationManager.onPageLoaded(tabId, wc, url).catch((error) => {
        this.logger.debug('Translation check failed', { tabId, error: (error as Error).message });
      });
    });

    wc.on('did-navigate-in-page', (_event, url) => {
      if (wc.isDestroyed()) return;
      this.updateTabState(tabId, {
        url,
        canGoBack: wc.canGoBack(),
        canGoForward: wc.canGoForward(),
      });

      // Record in-page (SPA) navigations to history
      if (this.onNavigateCallback) {
        const title = wc.getTitle() || '';
        this.onNavigateCallback(url, title);
      }
    });

    wc.on('page-title-updated', (_event, title) => {
      this.updateTabState(tabId, { title });

      // Update history with the final title (often unavailable at navigate time)
      const tab = this.tabs.get(tabId);
      if (tab && tab.state.url && this.onNavigateCallback) {
        this.onNavigateCallback(tab.state.url, title);
      }
    });

    wc.on('audio-state-changed', (event) => {
      this.updateTabState(tabId, { isAudioPlaying: event.audible });
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      if (favicons.length > 0) {
        this.updateTabState(tabId, { favicon: favicons[0] });
      }
    });

    // Capture keyboard shortcuts from BrowserView (web content has focus)
    wc.on('before-input-event', (event, input) => {
      if (!this.window || this.window.isDestroyed()) return;
      const mod = input.meta || input.control;
      if (!mod) return;

      if (input.key === 't' && input.type === 'keyDown') {
        event.preventDefault();
        this.createTab({ active: true }).then(() => this.focusAddressBar());
      } else if (input.key === 'w' && input.type === 'keyDown') {
        event.preventDefault();
        if (this.activeTabId) this.closeTab(this.activeTabId);
      } else if (input.key === 'l' && input.type === 'keyDown') {
        event.preventDefault();
        this.focusAddressBar();
      } else if (input.key === 'f' && input.type === 'keyDown') {
        event.preventDefault();
        this.window.webContents.send('open-find');
      } else if ((input.key === '=' || input.key === '+') && input.type === 'keyDown') {
        event.preventDefault();
        this.zoomIn();
      } else if (input.key === '-' && input.type === 'keyDown') {
        event.preventDefault();
        this.zoomOut();
      } else if (input.key === '0' && input.type === 'keyDown') {
        event.preventDefault();
        this.zoomReset();
      } else if (input.shift && input.key === 'R' && input.type === 'keyDown') {
        event.preventDefault();
        this.window.webContents.send('toggle-reading-mode');
      } else if (input.shift && input.key === 'T' && input.type === 'keyDown') {
        event.preventDefault();
        this.window.webContents.send('toggle-translate');
      } else if (input.key === 'p' && input.type === 'keyDown') {
        event.preventDefault();
        wc.print();
      } else if (input.key === ',' && input.type === 'keyDown') {
        event.preventDefault();
        this.window.webContents.send('open-settings');
      }
    });

    // Open target="_blank" links as new tabs
    wc.setWindowOpenHandler(({ url }) => {
      if (isSafeWebUrl(url)) {
        this.createTab({ url, active: true });
      } else {
        this.logger.warn('Blocked page-initiated window with non-web URL', { tabId });
      }
      return { action: 'deny' };
    });
  }

  private updateTabState(tabId: string, updates: Partial<TabState>): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    Object.assign(tab.state, updates);
    this.broadcastTabUpdate();
  }

  private broadcastTabUpdate(): void {
    if (!this.window || this.window.isDestroyed()) return;

    const event: TabUpdateEvent = {
      tabs: this.getAllTabStates(),
      activeTabId: this.activeTabId,
    };

    this.window.webContents.send('tab:updated', event);
  }

  private repositionActiveView(): void {
    if (!this.activeTabId || !this.window || this.window.isDestroyed()) return;

    const tab = this.tabs.get(this.activeTabId);
    if (tab) {
      tab.view.setBounds(this.effectiveBounds());
    }
  }
}
