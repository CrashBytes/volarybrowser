/**
 * Volary Browser - Main Process Entry Point
 * 
 * Application Lifecycle Orchestration:
 * - Coordinates subsystem initialization (window manager, IPC, vault)
 * - Manages application state transitions (ready -> running -> shutdown)
 * - Enforces graceful shutdown with resource cleanup
 * - Implements single-instance application pattern
 * 
 * Architectural Philosophy:
 * - Dependency Injection: Subsystems receive their dependencies explicitly
 * - Fail-Fast: Initialization errors halt startup with clear diagnostics
 * - Observable Lifecycle: Each state transition is logged for debugging
 * - Graceful Degradation: Non-critical failures don't block startup
 * 
 * Security Considerations:
 * - Single instance enforcement prevents session hijacking
 * - Secure defaults applied before any window creation
 * - Certificate validation enforced for all HTTPS connections
 * 
 * @module main
 */

import { app, BrowserWindow, powerMonitor, session } from 'electron';
import { config } from './config';
import { WindowManager } from './window-manager';
import { IPCHandlers } from './ipc-handlers';
import { VaultManager } from './security/vault-manager';
import { TabManager } from './tab-manager';
import { ExtensionManager } from './extensions/extension-manager';
import { LoggerFactory, LogLevel } from './utils/logger';
import { AppLifecycleState, ILogger } from './types';
import { initDatabase, closeDatabase } from '../../core/storage/database';
import { HistoryManager } from './history-manager';
import { DownloadManager } from './download-manager';
import { NetworkFilter } from './privacy/network-filter';
import { HeaderPrivacy } from './privacy/header-privacy';
import { PermissionHandler } from './permission-dialog';
import { CrashRecovery } from './crash-recovery';
import { AppMenu } from './app-menu';
import { setMediaVault } from './context-menu';
import { mediaSniffer } from './media/media-sniffer';
import { setSearchEngine } from './utils/url-validator';
import { getSetting } from '../../core/storage/repositories/settings';
import { ReadingMode } from './reading-mode';
import { ForceDarkMode } from './privacy/force-dark-mode';
import { ColorblindMode } from './privacy/colorblind-mode';
import { TranslationManager } from './translation/translation-manager';
import { FingerprintResistance } from './privacy/fingerprint-resistance';
import { CookieManager } from './privacy/cookie-manager';
import { BlocklistUpdater } from './privacy/blocklist-updater';
import { applyDoHConfig } from './privacy/doh-config';

/**
 * Application Controller
 * 
 * Central orchestrator for application lifecycle.
 * Coordinates initialization, runtime, and shutdown phases.
 * 
 * Design Pattern: Facade
 * - Provides simplified interface to complex subsystem initialization
 * - Hides complexity of startup sequence from external consumers
 */
class VolaryBrowser {
  private logger: ILogger;
  private windowManager: WindowManager;
  private vaultManager: VaultManager;
  private tabManager: TabManager;
  private extensionManager: ExtensionManager;
  private historyManager: HistoryManager;
  private downloadManager: DownloadManager;
  private networkFilter: NetworkFilter;
  private headerPrivacy!: HeaderPrivacy;
  private fingerprintResistance: FingerprintResistance;
  private cookieManager: CookieManager;
  private blocklistUpdater: BlocklistUpdater;
  private permissionHandler: PermissionHandler;
  private crashRecovery: CrashRecovery;
  private readingMode: ReadingMode;
  private forceDarkMode: ForceDarkMode;
  private colorblindMode: ColorblindMode;
  private translationManager: TranslationManager;
  private ipcHandlers: IPCHandlers;
  private lifecycleState: AppLifecycleState = AppLifecycleState.INITIALIZING;

  /**
   * Flag to prevent duplicate shutdown sequences
   */
  private isShuttingDown: boolean = false;

  constructor() {
    // Set app name before anything else (macOS menu bar, Dock)
    app.setName('Volary Browser');
    if (process.platform === 'darwin') {
      // This helps with About panel but macOS menu bar requires the packaged app's Info.plist
      app.setAboutPanelOptions({
        applicationName: 'Volary Browser',
        // Substituted from package.json at build time.
        applicationVersion: process.env.VOLARY_VERSION ?? app.getVersion(),
      });
    }

    // Initialize configuration system FIRST (required by all subsystems)
    config.initialize();
    
    // Initialize logger (depends on config for log level)
    this.setupLogging();
    this.logger = LoggerFactory.create('VolaryBrowser');

    this.logger.info('Volary Browser initializing', {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });

    // Initialize subsystems (dependencies injected)
    this.windowManager = new WindowManager();
    this.vaultManager = new VaultManager();
    this.tabManager = new TabManager();
    this.extensionManager = new ExtensionManager();
    this.historyManager = new HistoryManager();
    this.downloadManager = new DownloadManager();
    this.networkFilter = new NetworkFilter();
    this.fingerprintResistance = new FingerprintResistance();
    this.cookieManager = new CookieManager();
    this.blocklistUpdater = new BlocklistUpdater();
    this.permissionHandler = new PermissionHandler();
    this.crashRecovery = new CrashRecovery();
    this.readingMode = new ReadingMode(this.tabManager);
    this.forceDarkMode = new ForceDarkMode();
    this.colorblindMode = new ColorblindMode();
    this.translationManager = new TranslationManager();
    this.ipcHandlers = new IPCHandlers(
      this.windowManager, this.vaultManager, this.tabManager,
      this.historyManager, this.downloadManager, this.extensionManager,
      this.readingMode, this.forceDarkMode, this.colorblindMode,
      this.translationManager
    );

    // Configure application behavior
    this.configureApplicationDefaults();

    // Apply DNS over HTTPS before app.ready
    applyDoHConfig();

    // Register lifecycle handlers
    this.registerLifecycleHandlers();
  }

  /**
   * Configure logging system
   * 
   * Development: Verbose debug logging
   * Production: Info level, structured JSON output
   */
  private setupLogging(): void {
    if (config.app.isDevelopment) {
      LoggerFactory.setDefaultLevel(LogLevel.DEBUG);
    } else {
      LoggerFactory.setDefaultLevel(LogLevel.INFO);
    }
  }

  /**
   * Configure application-wide defaults
   * 
   * Security-first configuration:
   * - Disable GPU in headless environments
   * - Enable hardware acceleration where available
   * - Set user agent to avoid fingerprinting
   */
  private configureApplicationDefaults(): void {
    // Disable GPU in CI/headless environments, or when explicitly requested
    // via VOLARY_DISABLE_GPU=1. Routing compositing through software avoids
    // GPU-process faults (e.g. Skia SharedImageManager SIGTRAP crashes) that
    // some heavy/video pages can trigger.
    const gpuDisableRequested =
      process.env.VOLARY_DISABLE_GPU === '1' || process.env.VOLARY_DISABLE_GPU === 'true';
    if (process.env.CI === 'true' || process.env.HEADLESS === 'true' || gpuDisableRequested) {
      app.disableHardwareAcceleration();
      this.logger.info('GPU acceleration disabled', {
        reason: gpuDisableRequested ? 'VOLARY_DISABLE_GPU' : 'headless',
      });
    }

    // Set application name (used in window titles, notifications)
    app.setName(config.app.appName);

    if (process.env.VOLARY_USER_DATA_PATH) {
      this.logger.info('Custom user data path set', {
        path: process.env.VOLARY_USER_DATA_PATH,
      });
    }
  }

  /**
   * Register Electron lifecycle event handlers
   * 
   * Lifecycle phases:
   * 1. ready: App initialized, safe to create windows
   * 2. activate: macOS dock icon clicked (reopen window)
   * 3. window-all-closed: Last window closed (quit on Windows/Linux)
   * 4. before-quit: User initiated quit (save state)
   * 5. will-quit: Final cleanup before termination
   */
  private registerLifecycleHandlers(): void {
    // Application ready - create window and initialize subsystems
    app.on('ready', async () => {
      try {
        await this.onReady();
      } catch (error) {
        this.logger.error('Fatal error during initialization', error as Error);
        app.quit();
      }
    });

    // macOS specific: Reactivate app when dock icon clicked
    app.on('activate', async () => {
      // On macOS, re-create window if none exist
      if (BrowserWindow.getAllWindows().length === 0) {
        this.logger.info('Reactivating application (macOS)');
        await this.createMainWindow();
        await this.attachMainWindow();
      }
    });

    // All windows closed - quit application (except macOS)
    app.on('window-all-closed', () => {
      // On macOS, apps stay active until explicitly quit
      if (process.platform !== 'darwin') {
        this.logger.info('All windows closed, quitting application');
        app.quit();
      }
    });

    // Before quit - persist state and cleanup
    app.on('before-quit', async (event) => {
      if (!this.isShuttingDown) {
        event.preventDefault();
        await this.onBeforeQuit();
      }
    });

    // Will quit - final cleanup
    app.on('will-quit', () => {
      this.onWillQuit();
    });

    // Render process crash - log and potentially recover
    app.on('render-process-gone', (_event, _webContents, details) => {
      this.logger.error('Renderer process crashed', undefined, {
        reason: details.reason,
        exitCode: details.exitCode,
      });

      // Save tab state so it can be restored after restart
      const tabs = this.tabManager.getAllTabStates();
      this.crashRecovery.saveTabs(tabs);
    });

    // System suspend / screen lock — suspend tab rendering so the app
    // releases GPU and compositor resources and macOS can background it cleanly.
    powerMonitor.on('suspend', () => {
      this.logger.info('System suspending — suspending tab views');
      this.tabManager.suspendAllViews();
    });

    powerMonitor.on('lock-screen', () => {
      this.logger.info('Screen locked — suspending tab views');
      this.tabManager.suspendAllViews();
    });

    // System resume / screen unlock — restore tab rendering.
    powerMonitor.on('resume', () => {
      this.logger.info('System resumed — resuming tab views');
      this.tabManager.resumeAllViews();
    });

    powerMonitor.on('unlock-screen', () => {
      this.logger.info('Screen unlocked — resuming tab views');
      this.tabManager.resumeAllViews();
    });

    // Hardening for every webContents (UI window, tabs, anything created
    // later): no <webview> embedding and no Web Bluetooth device picker.
    app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (event) => {
        event.preventDefault();
        this.logger.warn('Blocked <webview> attach');
      });
      contents.on('select-bluetooth-device', (event, _devices, callback) => {
        event.preventDefault();
        callback('');
      });
    });

    // Child process crash - log for diagnostics
    app.on('child-process-gone', (_event, details) => {
      this.logger.error('Child process crashed', undefined, {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
        name: details.name,
      });
    });
  }

  /**
   * Application ready handler
   * 
   * Initialization sequence:
   * 1. Initialize configuration
   * 2. Configure security settings
   * 3. Initialize IPC handlers
   * 4. Create main window
   * 5. Load application UI
   * 
   * Critical Path: Any failure here should halt startup
   */
  private async onReady(): Promise<void> {
    this.logger.info('Application ready, initializing subsystems');
    this.lifecycleState = AppLifecycleState.READY;

    try {
      // Configuration already initialized in constructor
      this.logger.debug('Configuration ready', {
        isDevelopment: config.app.isDevelopment,
        userDataPath: config.app.userDataPath,
      });

      // Initialize database (required by vault, window state, and settings)
      initDatabase(config.app.userDataPath);
      this.logger.debug('Database initialized');

      // Load user settings
      try {
        const searchEngine = getSetting('searchEngine', 'duckduckgo');
        setSearchEngine(searchEngine as string);
      } catch { /* use defaults */ }

      // Initialize privacy/security systems
      this.headerPrivacy = new HeaderPrivacy();
      this.headerPrivacy.initialize();
      this.networkFilter.initialize();
      this.permissionHandler.initialize();
      this.forceDarkMode.initialize();
      this.colorblindMode.initialize();
      this.fingerprintResistance.initialize(getSetting<boolean>('fingerprintResistance', true));
      this.cookieManager.initialize(getSetting<boolean>('autoDeleteCookies', true));
      this.blocklistUpdater.initialize();
      this.tabManager.setForceDarkMode(this.forceDarkMode);
      this.tabManager.setColorblindMode(this.colorblindMode);
      this.tabManager.setFingerprintResistance(this.fingerprintResistance);
      this.tabManager.setCookieManager(this.cookieManager);
      this.translationManager.initialize();
      this.translationManager.setActiveTabResolver(() => this.tabManager.getActiveTabId());
      this.tabManager.setTranslationManager(this.translationManager);

      // Load expanded blocklists
      try {
        const domains = await this.blocklistUpdater.loadAll();
        if (domains.length > 0) {
          this.networkFilter.addDomains(domains);
          this.logger.info('Expanded blocklist loaded', { domains: domains.length, total: this.networkFilter.getDomainCount() });
        }
      } catch (error) {
        this.logger.error('Failed to load expanded blocklists', error as Error);
      }

      this.logger.debug('Privacy systems initialized');

      // Configure security policies (CSP for our UI)
      await this.configureSecurityPolicies();

      // Initialize IPC communication layer
      this.ipcHandlers.initialize();
      this.logger.debug('IPC handlers initialized');

      // Create main application window
      await this.createMainWindow();
      this.lifecycleState = AppLifecycleState.WINDOW_CREATED;

      // Window-independent callbacks: registered once for the process lifetime.
      this.tabManager.onNavigate((url, title) => {
        if (getSetting<boolean>('saveHistory', false)) {
          this.historyManager.recordVisit(url, title);
        }
        this.networkFilter.resetCount();
        // Persist tab state for crash recovery
        const tabs = this.tabManager.getAllTabStates();
        this.crashRecovery.saveTabs(tabs);
      });
      this.networkFilter.onBlockedCountUpdate((count, urls) => {
        const win = this.windowManager.getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send('privacy:blocked-count', { count, urls });
        }
      });

      // Connect TabManager and friends to the main window and create initial tab
      await this.attachMainWindow();

      // Initialize vault manager (encrypted storage)
      await this.vaultManager.initialize();
      mediaSniffer.install();
      setMediaVault(
        this.vaultManager.getMediaVault(),
        () => this.ipcHandlers.send('vault:request-unlock', null),
        (message) => this.ipcHandlers.send('toast:show', { message }),
      );
      // Auto-lock (inactivity, sleep, screen lock) must reach the UI too, so an
      // open media gallery drops its decrypted previews.
      // The main process hides tab content itself while a session that was
      // unlocked is locked again; the renderer's prompt is not the only guard.
      this.vaultManager.onStatusChange((status) => {
        this.tabManager.setContentLocked(status.requiresUnlock);
        this.ipcHandlers.send('vault:status-changed', status);
      });
      this.logger.debug('Vault manager initialized');

      // Initialize extension system
      await this.extensionManager.initialize();
      this.tabManager.setContentScriptInjector(
        this.extensionManager.getContentScriptInjector()
      );
      this.logger.debug('Extension manager initialized', {
        extensionCount: this.extensionManager.getAllExtensions().length,
      });

      this.logger.info('Volary Browser started successfully');
    } catch (error) {
      this.logger.error('Failed to initialize application', error as Error);
      throw error;
    }
  }

  /**
   * Configure security policies
   * 
   * Enforces:
   * - Content Security Policy (CSP)
   * - Certificate validation
   * - Permission request handling
   * - WebRequest filtering (future: ad/tracker blocking)
   */
  private async configureSecurityPolicies(): Promise<void> {
    this.logger.debug('Configuring security policies');

    const defaultSession = session.defaultSession;

    // Certificate validation (enforce HTTPS)
    defaultSession.setCertificateVerifyProc((request, callback) => {
      if (config.app.isDevelopment && request.hostname === 'localhost') {
        callback(0);
        return;
      }
      callback(-3);
    });

    this.logger.debug('Security policies configured');
  }

  /**
   * Create main application window
   * 
   * Window creation is deferred until app is ready to ensure:
   * - User data path is available
   * - Security policies are applied
   * - IPC handlers are registered
   */
  /**
   * Wire every window-bound subsystem to the current main window and open a
   * fresh tab in it. Runs on first launch and again whenever macOS recreates
   * the window after the last one was closed (Dock click / 'activate').
   */
  private async attachMainWindow(): Promise<void> {
    const mainWindow = this.windowManager.getMainWindow();
    if (!mainWindow) return;

    this.tabManager.setWindow(mainWindow);
    this.translationManager.setWindow(mainWindow);
    this.downloadManager.initialize(mainWindow);
    new AppMenu(this.tabManager, async () => {
      try {
        await this.tabManager.resetTabs();
      } catch (error) {
        // Tabs from the unlocked session may still be open: lock behind the prompt.
        this.logger.error('Could not close tabs; locking behind the prompt', error as Error);
        this.vaultManager.lock();
        return;
      }
      this.vaultManager.endSession();
    }).build(mainWindow);
    // Always start with a single fresh tab. Auto-restore of the previous
    // session is intentionally disabled: it serially awaited loadURL for
    // every saved tab here, blocking the rest of init (including the vault)
    // behind page loads that can hang. Clear any stale crash-recovery
    // state so a prior session can never resurface. Manual named sessions
    // remain available via the application menu.
    this.crashRecovery.clearSavedTabs();
    await this.tabManager.createTab({ active: true });
    this.logger.debug('Tab manager attached to window');
  }

  private async createMainWindow(): Promise<void> {
    this.logger.info('Creating main window');

    const windowConfig = config.window;
    this.windowManager.createWindow(windowConfig);

    // Window created successfully
    this.logger.info('Main window created', {
      width: windowConfig.width,
      height: windowConfig.height,
    });

    // Development: Install React DevTools
    if (config.app.isDevelopment) {
      try {
        // Uncomment when React DevTools extension is added
        // const { default: installExtension, REACT_DEVELOPER_TOOLS } = await import('electron-devtools-installer');
        // await installExtension(REACT_DEVELOPER_TOOLS);
        // this.logger.debug('React DevTools installed');
      } catch (error) {
        this.logger.warn('Failed to install React DevTools', { error: (error as Error).message });
      }
    }
  }

  /**
   * Before quit handler
   * 
   * Graceful shutdown sequence:
   * 1. Mark shutdown in progress (prevent duplicate calls)
   * 2. Close all windows (saves state)
   * 3. Flush encrypted vault to disk
   * 4. Cleanup resources
   * 5. Allow quit to proceed
   */
  private async onBeforeQuit(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    this.isShuttingDown = true;
    this.lifecycleState = AppLifecycleState.SHUTTING_DOWN;

    this.logger.info('Application shutting down');

    try {
      // Clear browsing data on exit if enabled
      if (getSetting<boolean>('clearDataOnExit', true)) {
        try {
          await session.defaultSession.clearStorageData({
            storages: ['cookies', 'localstorage', 'cachestorage', 'indexdb', 'shadercache', 'serviceworkers'],
          });
          await session.defaultSession.clearCache();
          this.logger.info('Browsing data cleared on exit');
        } catch (error) {
          this.logger.error('Failed to clear browsing data on exit', error as Error);
        }
      }

      // Destroy extensions and tabs before closing windows
      this.extensionManager.destroy();
      this.translationManager.destroy();
      this.tabManager.destroy();
      this.logger.debug('Tab and extension managers destroyed');

      // Close all windows gracefully (saves state)
      await this.windowManager.closeAllWindows();
      this.logger.debug('All windows closed');

      // Lock vault and cleanup
      this.vaultManager.lock();
      this.logger.debug('Vault locked');

      // Clear crash recovery state (clean shutdown)
      this.crashRecovery.clearSavedTabs();

      // Close database connection
      closeDatabase();
      this.logger.debug('Database closed');

      this.logger.info('Graceful shutdown complete');
    } catch (error) {
      this.logger.error('Error during shutdown', error as Error);
    } finally {
      // Allow quit to proceed
      app.quit();
    }
  }

  /**
   * Will quit handler
   * 
   * Final cleanup before process termination
   * Synchronous only (async not supported at this stage)
   */
  private onWillQuit(): void {
    this.lifecycleState = AppLifecycleState.TERMINATED;

    // Destroy subsystems
    this.ipcHandlers.destroy();
    this.extensionManager.destroy();
    this.translationManager.destroy();
    this.tabManager.destroy();
    this.vaultManager.destroy();
    this.windowManager.destroy();

    this.logger.info('Volary Browser terminated');
  }

  /**
   * Get current lifecycle state
   * 
   * Useful for debugging and state-dependent logic
   */
  public getLifecycleState(): AppLifecycleState {
    return this.lifecycleState;
  }
}

/**
 * Single instance enforcement
 * 
 * Prevents multiple instances of the browser from running.
 * Security: Prevents session confusion and data corruption.
 * UX: Focuses existing window instead of launching duplicate.
 */
// A custom profile folder must be set before the single-instance lock (which
// lives in userData) and before config reads userData; otherwise the database,
// vault and logs land in the default profile and a second profile can't start.
if (process.env.VOLARY_USER_DATA_PATH) {
  app.setPath('userData', process.env.VOLARY_USER_DATA_PATH);
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // Another instance is already running
  console.log('Another instance of Volary Browser is already running');
  app.quit();
} else {
  // We are the primary instance
  app.on('second-instance', (_event, _commandLine, _workingDirectory) => {
    // User tried to run a second instance - focus existing window
    const mainWindow = BrowserWindow.getAllWindows()[0];
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  // Create application instance
  new VolaryBrowser();
}

/**
 * Unhandled error handlers
 * 
 * Last resort error handling to prevent silent failures
 * Logs errors for diagnostics and debugging
 */
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  // In production, send to crash reporting service
  process.exit(1);
});

process.on('unhandledRejection', (reason, _promise) => {
  console.error('Unhandled Promise Rejection:', reason);
  // In production, log to monitoring service
});
