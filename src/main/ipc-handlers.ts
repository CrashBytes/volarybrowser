/**
 * IPC (Inter-Process Communication) Handlers
 * 
 * Architectural Role:
 * - Boundary layer between renderer and main process
 * - Security enforcement point (validate all renderer requests)
 * - Type-safe message routing
 * - Request/response coordination
 * 
 * Security Model:
 * - Never trust renderer input (validate everything)
 * - Whitelist pattern: Explicit allowed channels only
 * - Rate limiting on sensitive operations
 * - Audit logging for security-critical actions
 * 
 * Design Patterns:
 * - Command Pattern: Each IPC channel is a command
 * - Chain of Responsibility: Handler chain with validation
 * - Observer Pattern: Event emission to renderer
 * 
 * @module ipc-handlers
 */

import { ipcMain, BrowserWindow, IpcMainInvokeEvent, dialog } from 'electron';
import { isTrustedUiUrl } from './utils/trusted-ui';
import { IPCChannel, ILogger } from './types';
import { LoggerFactory } from './utils/logger';
import { WindowManager } from './window-manager';
import { VaultManager } from './security/vault-manager';
import { VaultLockedError } from './security/media-vault';
import { TabManager } from './tab-manager';
import { HistoryManager } from './history-manager';
import { DownloadManager } from './download-manager';
import { FindInPage } from './find-in-page';
import {
  windowFullscreenSchema,
  vaultInitializeSchema,
  vaultUnlockSchema,
  navNavigateToSchema,
  tabCloseSchema,
  tabReorderSchema,
  tabSwitchSchema,
  tabUpdateBoundsSchema,
  historySearchSchema,
  historyDeleteSchema,
  bookmarkCreateSchema,
  bookmarkDeleteSchema,
  bookmarkUpdateSchema,
  bookmarkMoveSchema,
  bookmarkGetTreeSchema,
  bookmarkGetChildrenSchema,
  bookmarkIsBookmarkedSchema,
  bookmarkSearchSchema,
  downloadActionSchema,
  settingsGetSchema,
  settingsSetSchema,
  translateTabSchema,
  translateSiteSchema,
  translateLangSchema,
  findStartSchema,
  vaultMediaIdSchema,
  zodValidator,
} from './schemas/ipc-schemas';
import {
  createBookmark, deleteBookmark, updateBookmark, moveBookmark,
  getBookmarkTree, getChildren, isBookmarked, searchBookmarks,
} from '../../core/storage/repositories/bookmarks';
import { isBookmarkStoreOpen, BookmarksLockedError } from '../../core/storage/bookmark-store';
import { getSetting, setSetting, getAllSettings } from '../../core/storage/repositories/settings';
import { saveSession, listSessions, getSession, deleteSession } from '../../core/storage/repositories/sessions';
import { ExtensionManager } from './extensions/extension-manager';
import { ReadingMode } from './reading-mode';
import { ForceDarkMode } from './privacy/force-dark-mode';
import { ColorblindMode, COLORBLIND_TYPES } from './privacy/colorblind-mode';
import { TranslationManager } from './translation/translation-manager';

/**
 * IPC Handler function signature
 * 
 * Async by default to support database operations and async workflows
 */
type IPCHandler<T = unknown, R = unknown> = (
  event: IpcMainInvokeEvent,
  payload: T
) => Promise<R> | R;

/**
 * IPC request validator
 * 
 * Validates payload structure before handler execution
 * Prevents type coercion attacks and malformed requests
 */
type IPCValidator<T = unknown> = (payload: unknown) => payload is T;

/**
 * Handler registration entry
 * 
 * Combines handler, validator, and metadata for comprehensive routing
 */
interface HandlerRegistration<T = unknown, R = unknown> {
  channel: IPCChannel;
  handler: IPCHandler<T, R>;
  validator?: IPCValidator<T>;
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
}

/**
 * IPC Communication Bridge
 * 
 * Central coordinator for main/renderer process communication.
 * Implements security controls, validation, and structured error handling.
 * 
 * Future Enhancements:
 * - Request queuing for rate-limited operations
 * - Distributed tracing for IPC calls
 * - Performance metrics collection
 */
export class IPCHandlers {
  private logger: ILogger;
  private windowManager: WindowManager;
  private vaultManager: VaultManager;
  private tabManager: TabManager;
  private historyManager: HistoryManager;
  private downloadManager: DownloadManager;
  private extensionManager: ExtensionManager;
  private readingMode: ReadingMode;
  private forceDarkMode: ForceDarkMode;
  private colorblindMode: ColorblindMode;
  private translationManager: TranslationManager;
  private findInPage: FindInPage;
  private handlers: Map<IPCChannel, HandlerRegistration> = new Map();

  /**
   * Rate limit tracking
   *
   * Key: `${channel}:${senderId}`
   * Value: Array of request timestamps
   */
  private rateLimitMap: Map<string, number[]> = new Map();

  constructor(
    windowManager: WindowManager,
    vaultManager: VaultManager,
    tabManager: TabManager,
    historyManager: HistoryManager,
    downloadManager: DownloadManager,
    extensionManager: ExtensionManager,
    readingMode: ReadingMode,
    forceDarkMode: ForceDarkMode,
    colorblindMode: ColorblindMode,
    translationManager: TranslationManager,
  ) {
    this.logger = LoggerFactory.create('IPCHandlers');
    this.windowManager = windowManager;
    this.vaultManager = vaultManager;
    this.tabManager = tabManager;
    this.historyManager = historyManager;
    this.downloadManager = downloadManager;
    this.extensionManager = extensionManager;
    this.readingMode = readingMode;
    this.forceDarkMode = forceDarkMode;
    this.colorblindMode = colorblindMode;
    this.translationManager = translationManager;
    this.findInPage = new FindInPage(tabManager);
  }

  /**
   * Initialize IPC handlers
   * 
   * Registers all command handlers with validation and rate limiting
   * Call after app is ready but before windows are created
   */
  public initialize(): void {
    this.logger.info('Initializing IPC handlers');

    // Register window management handlers
    this.registerWindowHandlers();

    // Register vault handlers (placeholder for future implementation)
    this.registerVaultHandlers();

    // Register navigation handlers
    this.registerNavigationHandlers();

    // Register tab management handlers
    this.registerTabHandlers();

    // Register history handlers
    this.registerHistoryHandlers();

    // Register bookmark handlers
    this.registerBookmarkHandlers();

    // Register download handlers
    this.registerDownloadHandlers();

    // Register settings handlers
    this.registerSettingsHandlers();

    // Register find-in-page handlers
    this.registerFindHandlers();

    // Register zoom handlers
    this.registerZoomHandlers();

    // Register reading mode / dark mode handlers
    this.registerViewHandlers();

    // Register page translation handlers
    this.registerTranslateHandlers();

    // Register vault media handlers
    this.registerVaultMediaHandlers();

    // Register session handlers
    this.registerSessionHandlers();

    // Register extension handlers
    this.registerExtensionHandlers();

    this.logger.info(`Registered ${this.handlers.size} IPC handlers`);
  }

  /**
   * Register a handler with validation and rate limiting
   * 
   * @param registration - Handler registration configuration
   */
  private register<T = unknown, R = unknown>(
    registration: HandlerRegistration<T, R>
  ): void {
    const { channel, handler, validator, rateLimit } = registration;

    // Wrap handler with validation and rate limiting
    const wrappedHandler = async (
      event: IpcMainInvokeEvent,
      payload: unknown
    ): Promise<R> => {
      const startTime = Date.now();
      
      try {
        // Sender check: only the browser's own UI page, in its top frame,
        // may call into the main process.
        if (!this.isTrustedSender(event)) {
          this.logger.warn('Rejected IPC from untrusted sender', {
            channel,
            senderId: event.sender.id,
          });
          throw new Error('Unauthorized IPC sender');
        }

        // Rate limit check
        if (rateLimit && !this.checkRateLimit(event, channel, rateLimit)) {
          this.logger.warn('Rate limit exceeded', {
            channel,
            senderId: event.sender.id,
          });
          throw new Error('Rate limit exceeded');
        }

        // Payload validation
        if (validator && !validator(payload)) {
          // The payload is not logged: it may hold a vault password.
          this.logger.warn('Invalid payload', { channel });
          throw new Error('Invalid payload structure');
        }

        // Execute handler
        this.logger.debug('IPC handler invoked', { channel });
        const result = await handler(event, payload as T);
        
        const duration = Date.now() - startTime;
        this.logger.debug('IPC handler completed', { channel, duration });
        
        return result;
      } catch (error) {
        const duration = Date.now() - startTime;
        this.logger.error('IPC handler error', error as Error, {
          channel,
          duration,
        });
        throw error;
      }
    };

    // Register with Electron's IPC system
    ipcMain.handle(channel, wrappedHandler);
    this.handlers.set(channel, registration as unknown as HandlerRegistration);

    this.logger.debug('Registered IPC handler', { channel });
  }

  /**
   * Whether an IPC call comes from the browser UI's top frame. Tab
   * BrowserViews get no preload, so this is defense in depth: it keeps the
   * bridge closed even if some other page ever ends up holding it.
   */
  private isTrustedSender(event: IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null) return false;
    return isTrustedUiUrl(frame.url);
  }

  /**
   * Check rate limit for request
   * 
   * Implements sliding window rate limiting
   * 
   * @returns true if request allowed, false if rate limit exceeded
   */
  private checkRateLimit(
    event: IpcMainInvokeEvent,
    channel: IPCChannel,
    limit: { maxRequests: number; windowMs: number }
  ): boolean {
    const key = `${channel}:${event.sender.id}`;
    const now = Date.now();
    const windowStart = now - limit.windowMs;

    // Get existing requests
    const requests = this.rateLimitMap.get(key) || [];

    // Filter to window
    const recentRequests = requests.filter((timestamp) => timestamp > windowStart);

    // Check limit
    if (recentRequests.length >= limit.maxRequests) {
      return false;
    }

    // Record request
    recentRequests.push(now);
    this.rateLimitMap.set(key, recentRequests);

    return true;
  }

  /**
   * Register window management handlers
   * 
   * Handlers for window operations (minimize, maximize, close, fullscreen)
   */
  private registerWindowHandlers(): void {
    // Minimize window
    this.register({
      channel: IPCChannel.WINDOW_MINIMIZE,
      handler: (event) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window && !window.isDestroyed()) {
          window.minimize();
        }
      },
    });

    // Maximize/restore window
    this.register({
      channel: IPCChannel.WINDOW_MAXIMIZE,
      handler: (event) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window && !window.isDestroyed()) {
          if (window.isMaximized()) {
            window.unmaximize();
          } else {
            window.maximize();
          }
        }
      },
    });

    // Close window
    this.register({
      channel: IPCChannel.WINDOW_CLOSE,
      handler: (event) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window && !window.isDestroyed()) {
          window.close();
        }
      },
    });

    // Toggle fullscreen
    this.register({
      channel: IPCChannel.WINDOW_FULLSCREEN,
      handler: (event, payload: { fullscreen: boolean }) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window && !window.isDestroyed()) {
          window.setFullScreen(payload.fullscreen);
        }
      },
      validator: zodValidator(windowFullscreenSchema),
    });
  }

  /**
   * Register vault handlers
   * 
   * Security-critical operations with strict rate limiting
   * Integrated with VaultManager for full encryption functionality
   */
  private registerVaultHandlers(): void {
    // Vault initialization (first-time setup)
    this.register({
      channel: IPCChannel.VAULT_INITIALIZE,
      handler: async (_event, payload: { password: string; authLevel?: number }) => {
        this.logger.info('Vault initialization requested', { 
          authLevel: payload.authLevel || 1 
        });
        
        const result = await this.vaultManager.initializeVault(
          payload.password,
          payload.authLevel as any || 1
        );
        
        // Broadcast status change to all windows
        if (result.success) {
          const status = this.vaultManager.getStatus();
          this.send('vault:status-changed', status);
        }
        
        return result;
      },
      validator: zodValidator(vaultInitializeSchema),
      rateLimit: {
        maxRequests: 3, // 3 attempts
        windowMs: 300000, // per 5 minutes
      },
    });

    // Vault unlock
    this.register({
      channel: IPCChannel.VAULT_UNLOCK,
      handler: async (_event, payload: { password: string }) => {
        this.logger.info('Vault unlock requested');
        
        const result = await this.vaultManager.unlock(payload.password);
        
        // Broadcast status change to all windows
        if (result.success) {
          const status = this.vaultManager.getStatus();
          this.send('vault:status-changed', status);
        }
        
        return result;
      },
      validator: zodValidator(vaultUnlockSchema),
      rateLimit: {
        maxRequests: 5, // 5 attempts
        windowMs: 60000, // per minute
      },
    });

    // Vault lock
    this.register({
      channel: IPCChannel.VAULT_LOCK,
      handler: async (_event) => {
        this.logger.info('Vault lock requested');
        
        // A lock the user asks for ends the vault session: close its tabs,
        // then lock without the full-screen prompt. The status change
        // reaches the window through the vault's status listener.
        try {
          await this.tabManager.resetTabs();
        } catch (error) {
          // Tabs from the unlocked session may still be open: lock behind the prompt.
          this.logger.error('Could not close tabs; locking behind the prompt', error as Error);
          return this.vaultManager.lock();
        }
        return this.vaultManager.endSession();
      },
    });

    // Vault status query
    this.register({
      channel: IPCChannel.VAULT_STATUS,
      handler: async (_event) => {
        return this.vaultManager.getStatus();
      },
    });
  }

  /**
   * Register navigation handlers
   *
   * Delegates to TabManager to operate on the active tab's webContents
   */
  private registerNavigationHandlers(): void {
    this.register({
      channel: IPCChannel.NAV_GO_BACK,
      handler: () => {
        this.tabManager.goBack();
      },
    });

    this.register({
      channel: IPCChannel.NAV_GO_FORWARD,
      handler: () => {
        this.tabManager.goForward();
      },
    });

    this.register({
      channel: IPCChannel.NAV_RELOAD,
      handler: () => {
        this.tabManager.reload();
      },
    });

    this.register({
      channel: IPCChannel.NAV_NAVIGATE_TO,
      handler: async (_event, payload: { url: string }) => {
        this.logger.debug('Navigation requested', { url: payload.url });
        return this.tabManager.navigate(payload.url);
      },
      validator: zodValidator(navNavigateToSchema),
    });
  }

  /**
   * Register tab management handlers
   *
   * Delegates to TabManager for multi-tab browsing
   */
  private registerTabHandlers(): void {
    this.register({
      channel: IPCChannel.TAB_CREATE,
      handler: async (_event, payload: { url?: string }) => {
        return this.tabManager.createTab({ url: payload?.url });
      },
    });

    this.register({
      channel: IPCChannel.TAB_CLOSE,
      handler: async (_event, payload: { tabId: string }) => {
        return this.tabManager.closeTab(payload.tabId);
      },
      validator: zodValidator(tabCloseSchema),
    });

    this.register({
      channel: IPCChannel.TAB_SWITCH,
      handler: async (_event, payload: { tabId: string }) => {
        return this.tabManager.switchTab(payload.tabId);
      },
      validator: zodValidator(tabSwitchSchema),
    });

    this.register({
      channel: IPCChannel.TAB_GET_ALL,
      handler: async () => {
        return {
          tabs: this.tabManager.getAllTabStates(),
          activeTabId: this.tabManager.getActiveTabId(),
        };
      },
    });

    this.register({
      channel: IPCChannel.TAB_UPDATE_BOUNDS,
      handler: (_event, payload: { x: number; y: number; width: number; height: number }) => {
        this.tabManager.updateBounds(payload);
      },
      validator: zodValidator(tabUpdateBoundsSchema),
    });

    this.register({
      channel: IPCChannel.TAB_TOGGLE_PIN,
      handler: async (_event, payload: { tabId: string }) => {
        const pinned = this.tabManager.togglePin(payload.tabId);
        return { pinned };
      },
    });

    this.register({
      channel: IPCChannel.TAB_TOGGLE_MUTE,
      handler: async (_event, payload: { tabId: string }) => {
        const muted = this.tabManager.toggleMute(payload.tabId);
        return { muted };
      },
    });

    this.register({
      channel: IPCChannel.TAB_REORDER,
      handler: async (_event, payload: { tabId: string; newIndex: number }) => {
        const moved = this.tabManager.reorderTab(payload.tabId, payload.newIndex);
        return { success: moved };
      },
      validator: zodValidator(tabReorderSchema),
    });
  }

  // -- History --

  private registerHistoryHandlers(): void {
    this.register({
      channel: IPCChannel.HISTORY_SEARCH,
      handler: async (_event, payload: { query: string; limit?: number }) => {
        return this.historyManager.search(payload.query, payload.limit);
      },
      validator: zodValidator(historySearchSchema),
    });

    this.register({
      channel: IPCChannel.HISTORY_GET_RECENT,
      handler: async (_event, payload: { limit?: number }) => {
        return this.historyManager.getRecent(payload?.limit);
      },
    });

    this.register({
      channel: IPCChannel.HISTORY_DELETE,
      handler: async (_event, payload: { id: number }) => {
        this.historyManager.deleteEntry(payload.id);
        return { success: true };
      },
      validator: zodValidator(historyDeleteSchema),
    });

    this.register({
      channel: IPCChannel.HISTORY_CLEAR,
      handler: async () => {
        this.historyManager.clearAll();
        return { success: true };
      },
    });
  }

  // -- Bookmarks --

  /**
   * Bookmarks live in the vault. While it is locked, reads come back empty
   * and a write asks the UI for the vault password and then fails.
   */
  private bookmarkWrite<T>(write: () => T): T {
    if (!isBookmarkStoreOpen()) {
      this.send('vault:request-unlock', null);
      throw new BookmarksLockedError();
    }
    return write();
  }

  private registerBookmarkHandlers(): void {
    this.register({
      channel: IPCChannel.BOOKMARK_CREATE,
      handler: async (_event, payload: { parentId: number; title: string; url: string | null; isFolder?: boolean }) => {
        const id = this.bookmarkWrite(() => createBookmark(payload.parentId, payload.title, payload.url, payload.isFolder));
        this.logger.info('Bookmark created', { id });
        return { success: true, id };
      },
      validator: zodValidator(bookmarkCreateSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_DELETE,
      handler: async (_event, payload: { id: number }) => {
        this.bookmarkWrite(() => deleteBookmark(payload.id));
        return { success: true };
      },
      validator: zodValidator(bookmarkDeleteSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_UPDATE,
      handler: async (_event, payload: { id: number; title?: string; url?: string }) => {
        this.bookmarkWrite(() => updateBookmark(payload.id, payload.title, payload.url));
        return { success: true };
      },
      validator: zodValidator(bookmarkUpdateSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_MOVE,
      handler: async (_event, payload: { id: number; newParentId: number; newPosition: number }) => {
        this.bookmarkWrite(() => moveBookmark(payload.id, payload.newParentId, payload.newPosition));
        return { success: true };
      },
      validator: zodValidator(bookmarkMoveSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_GET_TREE,
      handler: async (_event, payload: { rootId: number }) => {
        return isBookmarkStoreOpen() ? getBookmarkTree(payload.rootId) : null;
      },
      validator: zodValidator(bookmarkGetTreeSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_GET_CHILDREN,
      handler: async (_event, payload: { parentId: number }) => {
        return isBookmarkStoreOpen() ? getChildren(payload.parentId) : [];
      },
      validator: zodValidator(bookmarkGetChildrenSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_IS_BOOKMARKED,
      handler: async (_event, payload: { url: string }) => {
        return isBookmarkStoreOpen() ? isBookmarked(payload.url) : null;
      },
      validator: zodValidator(bookmarkIsBookmarkedSchema),
    });

    this.register({
      channel: IPCChannel.BOOKMARK_SEARCH,
      handler: async (_event, payload: { query: string; limit?: number }) => {
        return isBookmarkStoreOpen() ? searchBookmarks(payload.query, payload.limit) : [];
      },
      validator: zodValidator(bookmarkSearchSchema),
    });
  }

  // -- Downloads --

  private registerDownloadHandlers(): void {
    this.register({
      channel: IPCChannel.DOWNLOAD_GET_ALL,
      handler: async () => this.downloadManager.getAllDownloads(),
    });

    this.register({
      channel: IPCChannel.DOWNLOAD_PAUSE,
      handler: async (_event, payload: { id: string }) => {
        return { success: this.downloadManager.pause(payload.id) };
      },
      validator: zodValidator(downloadActionSchema),
    });

    this.register({
      channel: IPCChannel.DOWNLOAD_RESUME,
      handler: async (_event, payload: { id: string }) => {
        return { success: this.downloadManager.resume(payload.id) };
      },
      validator: zodValidator(downloadActionSchema),
    });

    this.register({
      channel: IPCChannel.DOWNLOAD_CANCEL,
      handler: async (_event, payload: { id: string }) => {
        return { success: this.downloadManager.cancel(payload.id) };
      },
      validator: zodValidator(downloadActionSchema),
    });
  }

  // -- Settings --

  private registerSettingsHandlers(): void {
    this.register({
      channel: IPCChannel.SETTINGS_GET,
      handler: async (_event, payload: { key: string; defaultValue?: unknown }) => {
        return getSetting(payload.key, payload.defaultValue ?? null);
      },
      validator: zodValidator(settingsGetSchema),
    });

    this.register({
      channel: IPCChannel.SETTINGS_SET,
      handler: async (_event, payload: { key: string; value: unknown }) => {
        setSetting(payload.key, payload.value);
        if (payload.key.startsWith('translate')) {
          this.translationManager.reloadSettings();
        }
        return { success: true };
      },
      validator: zodValidator(settingsSetSchema),
    });

    this.register({
      channel: IPCChannel.SETTINGS_GET_ALL,
      handler: async () => getAllSettings(),
    });
  }

  // -- Find in Page --

  private registerFindHandlers(): void {
    this.register({
      channel: IPCChannel.FIND_START,
      handler: async (_event, payload: { text: string; forward?: boolean }) => {
        return this.findInPage.find(payload.text, payload.forward);
      },
      validator: zodValidator(findStartSchema),
    });

    this.register({
      channel: IPCChannel.FIND_NEXT,
      handler: async () => this.findInPage.findNext(),
    });

    this.register({
      channel: IPCChannel.FIND_PREVIOUS,
      handler: async () => this.findInPage.findPrevious(),
    });

    this.register({
      channel: IPCChannel.FIND_STOP,
      handler: async () => {
        this.findInPage.stop();
        return { success: true };
      },
    });
  }

  // -- Zoom --

  private registerZoomHandlers(): void {
    this.register({
      channel: IPCChannel.ZOOM_IN,
      handler: async () => ({ zoom: this.tabManager.zoomIn() }),
    });
    this.register({
      channel: IPCChannel.ZOOM_OUT,
      handler: async () => ({ zoom: this.tabManager.zoomOut() }),
    });
    this.register({
      channel: IPCChannel.ZOOM_RESET,
      handler: async () => ({ zoom: this.tabManager.zoomReset() }),
    });
    this.register({
      channel: IPCChannel.ZOOM_GET,
      handler: async () => ({ zoom: this.tabManager.getZoom() }),
    });
  }

  // -- Reading Mode & Dark Mode --

  private registerViewHandlers(): void {
    this.register({
      channel: IPCChannel.READING_MODE_TOGGLE,
      handler: async () => this.readingMode.toggle(),
    });

    this.register({
      channel: IPCChannel.DARK_MODE_TOGGLE,
      handler: async () => {
        const enabled = this.forceDarkMode.toggle();
        return { enabled };
      },
    });

    this.register({
      channel: IPCChannel.DARK_MODE_STATUS,
      handler: async () => ({ enabled: this.forceDarkMode.isEnabled() }),
    });

    this.register({
      channel: IPCChannel.COLORBLIND_CYCLE,
      handler: async () => {
        const mode = this.colorblindMode.cycle();
        return { mode, label: this.colorblindMode.getLabel() };
      },
    });

    this.register({
      channel: IPCChannel.COLORBLIND_SET,
      handler: async (_event, payload: { mode: string }) => {
        // The mode comes from the renderer: only accept a known one.
        const mode = COLORBLIND_TYPES.find((m) => m === payload.mode);
        if (mode) this.colorblindMode.setMode(mode);
        return { mode: this.colorblindMode.getMode(), label: this.colorblindMode.getLabel() };
      },
    });

    this.register({
      channel: IPCChannel.COLORBLIND_STATUS,
      handler: async () => ({
        mode: this.colorblindMode.getMode(),
        label: this.colorblindMode.getLabel(),
      }),
    });
  }

  // -- Page Translation --

  private registerTranslateHandlers(): void {
    this.register({
      channel: IPCChannel.TRANSLATE_PAGE,
      handler: async (_event, payload: { tabId?: string }) => this.translationManager.translateTab(payload.tabId),
      validator: zodValidator(translateTabSchema),
      rateLimit: { maxRequests: 30, windowMs: 60_000 },
    });

    this.register({
      channel: IPCChannel.TRANSLATE_RESTORE,
      handler: async (_event, payload: { tabId?: string }) => this.translationManager.restoreTab(payload.tabId),
      validator: zodValidator(translateTabSchema),
    });

    this.register({
      channel: IPCChannel.TRANSLATE_TOGGLE,
      handler: async (_event, payload: { tabId?: string }) => this.translationManager.toggle(payload.tabId),
      validator: zodValidator(translateTabSchema),
      rateLimit: { maxRequests: 30, windowMs: 60_000 },
    });

    this.register({
      channel: IPCChannel.TRANSLATE_GET_STATE,
      handler: async (_event, payload: { tabId?: string }) => this.translationManager.getState(payload.tabId),
      validator: zodValidator(translateTabSchema),
    });

    this.register({
      channel: IPCChannel.TRANSLATE_DISMISS,
      handler: async (_event, payload: { tabId?: string }) => this.translationManager.dismiss(payload.tabId),
      validator: zodValidator(translateTabSchema),
    });

    this.register({
      channel: IPCChannel.TRANSLATE_NEVER_SITE,
      handler: async (_event, payload: { host?: string; tabId?: string }) => ({
        host: await this.translationManager.addNeverSite(payload.host, payload.tabId),
      }),
      validator: zodValidator(translateSiteSchema),
    });

    this.register({
      channel: IPCChannel.TRANSLATE_ALWAYS_LANG,
      handler: async (_event, payload: { lang: string; tabId?: string }) => ({
        lang: await this.translationManager.addAlwaysLang(payload.lang, payload.tabId),
      }),
      validator: zodValidator(translateLangSchema),
    });

    this.register({
      channel: IPCChannel.TRANSLATE_NEVER_LANG,
      handler: async (_event, payload: { lang: string }) => ({
        lang: await this.translationManager.addNeverLang(payload.lang),
      }),
      validator: zodValidator(translateLangSchema),
    });
  }

  // -- Vault Media --

  private registerVaultMediaHandlers(): void {
    // All media is encrypted with the vault key. Every handler answers
    // { locked: true } instead of touching data while the vault is locked.
    const media = () => this.vaultManager.getMediaVault();
    const lockedResult = { success: false, locked: true, message: 'Vault is locked' };

    this.register({
      channel: IPCChannel.VAULT_MEDIA_LIST,
      handler: async () => {
        try {
          return { success: true, locked: false, items: await media().list() };
        } catch (error) {
          if (error instanceof VaultLockedError) return { ...lockedResult, items: [] };
          throw error;
        }
      },
    });

    this.register({
      channel: IPCChannel.VAULT_MEDIA_READ,
      handler: async (_event, payload: { id: string }) => {
        try {
          const { entry, bytes } = await media().read(payload.id);
          return { success: true, locked: false, entry, data: new Uint8Array(bytes) };
        } catch (error) {
          if (error instanceof VaultLockedError) return lockedResult;
          throw error;
        }
      },
      validator: zodValidator(vaultMediaIdSchema),
    });

    this.register({
      channel: IPCChannel.VAULT_MEDIA_EXPORT,
      handler: async (event, payload: { id: string }) => {
        try {
          const store = media();
          const entry = (await store.list()).find((e) => e.id === payload.id);
          if (!entry) return { success: false, locked: false, message: 'Not found' };

          const owner = BrowserWindow.fromWebContents(event.sender);
          const options = { defaultPath: entry.name, title: 'Export decrypted copy' };
          const result = owner
            ? await dialog.showSaveDialog(owner, options)
            : await dialog.showSaveDialog(options);
          if (result.canceled || !result.filePath) {
            return { success: false, locked: false, message: 'Cancelled' };
          }
          await store.exportTo(payload.id, result.filePath);
          return { success: true, locked: false, path: result.filePath };
        } catch (error) {
          if (error instanceof VaultLockedError) return lockedResult;
          throw error;
        }
      },
      validator: zodValidator(vaultMediaIdSchema),
    });

    this.register({
      channel: IPCChannel.VAULT_MEDIA_DELETE,
      handler: async (_event, payload: { id: string }) => {
        if (!media().isUnlocked()) return lockedResult;
        return { success: await media().delete(payload.id), locked: false };
      },
      validator: zodValidator(vaultMediaIdSchema),
    });
  }

  // -- Sessions --

  private registerSessionHandlers(): void {
    this.register({
      channel: IPCChannel.SESSION_SAVE,
      handler: async (_event, payload: { name: string }) => {
        const tabs = this.tabManager.getAllTabStates();
        const id = saveSession(payload.name, tabs.map(t => ({ url: t.url, title: t.title })));
        return { success: true, id };
      },
    });

    this.register({
      channel: IPCChannel.SESSION_LIST,
      handler: async () => listSessions(),
    });

    this.register({
      channel: IPCChannel.SESSION_RESTORE,
      handler: async (_event, payload: { id: number }) => {
        const session = getSession(payload.id);
        if (!session) return { success: false };
        for (const tab of session.tabs) {
          await this.tabManager.createTab({ url: tab.url, active: false });
        }
        return { success: true, tabCount: session.tabs.length };
      },
    });

    this.register({
      channel: IPCChannel.SESSION_DELETE,
      handler: async (_event, payload: { id: number }) => {
        deleteSession(payload.id);
        return { success: true };
      },
    });
  }

  // -- Extensions --

  private registerExtensionHandlers(): void {
    this.register({
      channel: IPCChannel.EXTENSION_GET_ALL,
      handler: async () => this.extensionManager.getAllExtensionInfo(),
    });

    this.register({
      channel: IPCChannel.EXTENSION_TOGGLE,
      handler: async (_event, payload: { id: string }) => {
        const enabled = this.extensionManager.toggleExtension(payload.id);
        return { success: true, enabled };
      },
    });

    this.register({
      channel: IPCChannel.EXTENSION_REMOVE,
      handler: async (_event, payload: { id: string }) => {
        const removed = await this.extensionManager.removeExtension(payload.id);
        return { success: removed };
      },
    });

    this.register({
      channel: IPCChannel.EXTENSION_LOAD,
      handler: async (_event, payload: { path: string }) => {
        const ext = await this.extensionManager.loadExtension(payload.path);
        return { success: !!ext, id: ext?.id };
      },
    });
  }

  /**
   * Send message from main to renderer
   *
   * Broadcasts events to all windows or specific window
   * 
   * @param channel - Event channel
   * @param payload - Event data
   * @param targetWindow - Specific window or null for broadcast
   */
  public send(channel: string, payload: unknown, targetWindow?: BrowserWindow): void {
    if (targetWindow) {
      targetWindow.webContents.send(channel, payload);
    } else {
      // Broadcast to all windows
      const windows = this.windowManager.getAllWindows();
      for (const window of windows) {
        window.webContents.send(channel, payload);
      }
    }
  }

  /**
   * Cleanup IPC handlers
   * 
   * Removes all registered handlers to prevent memory leaks
   */
  public destroy(): void {
    this.logger.info('Destroying IPC handlers');

    for (const [channel] of this.handlers) {
      ipcMain.removeHandler(channel);
    }

    this.handlers.clear();
    this.rateLimitMap.clear();
  }
}
