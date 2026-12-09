/**
 * Application Menu
 *
 * Native menu bar for macOS/Windows/Linux.
 * Provides discoverability for all browser features with keyboard accelerators.
 *
 * @module app-menu
 */

import { Menu, app, BrowserWindow, dialog } from 'electron';
import { TabManager } from './tab-manager';
import { saveSession, listSessions, getSession } from '../../core/storage/repositories/sessions';
import { getRecentHistory, deleteAllHistory } from '../../core/storage/repositories/history';
import { ILogger } from './types';
import { LoggerFactory } from './utils/logger';
import { saveAllImagesToVault } from './context-menu';

export interface MenuConfig {
  historyEnabled: boolean;
}

export class AppMenu {
  private logger: ILogger;
  private tabManager: TabManager;
  private mainWindow: BrowserWindow | null = null;
  private config: MenuConfig = { historyEnabled: true };

  private onLockVault: () => Promise<void>;

  constructor(tabManager: TabManager, onLockVault: () => Promise<void>) {
    this.logger = LoggerFactory.create('AppMenu');
    this.tabManager = tabManager;
    this.onLockVault = onLockVault;
  }

  /**
   * Update menu config and rebuild
   */
  updateConfig(config: Partial<MenuConfig>): void {
    Object.assign(this.config, config);
    if (this.mainWindow) this.build(this.mainWindow);
  }

  build(mainWindow: BrowserWindow): void {
    this.mainWindow = mainWindow;
    const isMac = process.platform === 'darwin';
    const send = (channel: string, ...args: unknown[]) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, ...args);
      }
    };

    const template: Electron.MenuItemConstructorOptions[] = [
      // App menu (macOS only)
      ...(isMac ? [{
        label: app.getName(),
        submenu: [
          { role: 'about' as const },
          { type: 'separator' as const },
          {
            label: 'Settings...',
            accelerator: 'Cmd+,',
            click: () => send('open-settings'),
          },
          { type: 'separator' as const },
          { role: 'hide' as const },
          { role: 'hideOthers' as const },
          { role: 'unhide' as const },
          { type: 'separator' as const },
          { role: 'quit' as const },
        ],
      }] : []),

      // File
      {
        label: 'File',
        submenu: [
          {
            label: 'New Tab',
            accelerator: 'CmdOrCtrl+T',
            click: async () => {
              await this.tabManager.createTab({ active: true });
              this.tabManager.focusAddressBar();
            },
          },
          {
            label: 'Close Tab',
            accelerator: 'CmdOrCtrl+W',
            click: () => {
              const activeId = this.tabManager.getActiveTabId();
              if (activeId) this.tabManager.closeTab(activeId);
            },
          },
          { type: 'separator' },
          {
            label: 'Save Session...',
            accelerator: 'CmdOrCtrl+Shift+S',
            click: async () => {
              const { response } = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                title: 'Save Session',
                message: 'Save all open tabs as a session?',
                detail: 'You can restore them later from File > Restore Session.',
                buttons: ['Cancel', 'Save'],
                defaultId: 1,
              });
              if (response === 1) {
                const tabs = this.tabManager.getAllTabStates();
                const name = `Session ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}`;
                saveSession(name, tabs.map(t => ({ url: t.url, title: t.title })));
              }
            },
          },
          {
            label: 'Restore Session',
            submenu: (() => {
              try {
                const sessions = listSessions();
                if (sessions.length === 0) {
                  return [{ label: 'No saved sessions', enabled: false }];
                }
                return sessions.slice(0, 10).map((s) => ({
                  label: `${s.name} (${s.tab_count} tabs)`,
                  click: async () => {
                    const session = getSession(s.id);
                    if (session) {
                      for (const tab of session.tabs) {
                        await this.tabManager.createTab({ url: tab.url, active: false });
                      }
                    }
                  },
                }));
              } catch {
                return [{ label: 'No saved sessions', enabled: false }];
              }
            })(),
          },
          { type: 'separator' },
          {
            label: 'Print...',
            accelerator: 'CmdOrCtrl+P',
            click: () => {
              const tab = this.tabManager.getActiveTab();
              if (tab) tab.view.webContents.print();
            },
          },
          ...(!isMac ? [
            { type: 'separator' as const },
            {
              label: 'Settings',
              accelerator: 'Ctrl+,',
              click: () => send('open-settings'),
            },
            { type: 'separator' as const },
            { role: 'quit' as const },
          ] : []),
        ],
      },

      // Edit
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
          { type: 'separator' },
          {
            label: 'Find...',
            accelerator: 'CmdOrCtrl+F',
            click: () => send('open-find'),
          },
        ],
      },

      // View
      {
        label: 'View',
        submenu: [
          {
            label: 'Reload',
            accelerator: 'CmdOrCtrl+R',
            click: () => this.tabManager.reload(),
          },
          {
            label: 'Force Reload',
            accelerator: 'CmdOrCtrl+Shift+R',
            click: () => {
              const tab = this.tabManager.getActiveTab();
              if (tab) tab.view.webContents.reloadIgnoringCache();
            },
          },
          { type: 'separator' },
          {
            label: 'Zoom In',
            accelerator: 'CmdOrCtrl+=',
            click: () => this.tabManager.zoomIn(),
          },
          {
            label: 'Zoom Out',
            accelerator: 'CmdOrCtrl+-',
            click: () => this.tabManager.zoomOut(),
          },
          {
            label: 'Actual Size',
            accelerator: 'CmdOrCtrl+0',
            click: () => this.tabManager.zoomReset(),
          },
          { type: 'separator' },
          {
            label: 'Reading Mode',
            accelerator: 'CmdOrCtrl+Shift+L',
            click: () => send('toggle-reading-mode'),
          },
          {
            label: 'Translate Page',
            accelerator: 'CmdOrCtrl+Shift+T',
            click: () => send('toggle-translate'),
          },
          {
            label: 'Force Dark Mode',
            click: () => mainWindow.webContents.send('toggle-dark-mode'),
          },
          { type: 'separator' },
          {
            label: 'Toggle Developer Tools',
            accelerator: isMac ? 'Cmd+Option+I' : 'Ctrl+Shift+I',
            click: () => {
              const tab = this.tabManager.getActiveTab();
              if (tab) tab.view.webContents.toggleDevTools();
            },
          },
          { role: 'togglefullscreen' },
        ],
      },

      // Bookmarks
      {
        label: 'Bookmarks',
        submenu: [
          {
            label: 'Bookmark This Page',
            accelerator: 'CmdOrCtrl+D',
            click: () => send('toggle-bookmark'),
          },
          {
            label: 'Bookmark Manager',
            accelerator: 'CmdOrCtrl+Alt+B',
            click: () => send('open-bookmark-manager'),
          },
          {
            label: 'Show Bookmarks Bar',
            type: 'checkbox',
            checked: true,
            click: (menuItem) => send('toggle-bookmarks-bar', menuItem.checked),
          },
        ],
      },

      // History (only when enabled)
      ...(this.config.historyEnabled ? [{
        label: 'History',
        submenu: [
          {
            label: 'Show All History',
            accelerator: 'CmdOrCtrl+Y',
            click: () => send('open-settings', 'privacy'),
          },
          { type: 'separator' as const },
          ...(() => {
            try {
              const recent = getRecentHistory(10);
              if (recent.length === 0) return [{ label: 'No history yet', enabled: false }];
              return recent.map((entry) => {
                const domain = (() => { try { return new URL(entry.url as string).hostname; } catch { return entry.url as string; } })();
                const label = entry.title ? `${(entry.title as string).slice(0, 40)} — ${domain}` : domain;
                return {
                  label,
                  click: () => this.tabManager.navigate(entry.url as string),
                };
              });
            } catch {
              return [{ label: 'No history yet', enabled: false }];
            }
          })(),
          { type: 'separator' as const },
          {
            label: 'Clear History',
            click: async () => {
              const { response } = await dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: 'Clear History',
                message: 'Are you sure you want to clear all browsing history?',
                buttons: ['Cancel', 'Clear'],
                defaultId: 0,
              });
              if (response === 1) {
                deleteAllHistory();
              }
            },
          },
        ],
      }] : []),

      // Tools
      {
        label: 'Tools',
        submenu: [
          {
            label: 'Colorblind Mode',
            submenu: [
              {
                label: 'Off',
                type: 'radio',
                click: () => send('set-colorblind', 'off'),
              },
              {
                label: 'Deuteranopia (red-green)',
                type: 'radio',
                click: () => send('set-colorblind', 'deuteranopia'),
              },
              {
                label: 'Protanopia (red-green)',
                type: 'radio',
                click: () => send('set-colorblind', 'protanopia'),
              },
              {
                label: 'Tritanopia (blue-yellow)',
                type: 'radio',
                click: () => send('set-colorblind', 'tritanopia'),
              },
            ],
          },
          { type: 'separator' },
          {
            label: 'Save All Images on Page to Vault',
            accelerator: 'CmdOrCtrl+Shift+M',
            click: () => {
              const tab = this.tabManager.getActiveTab();
              if (tab) saveAllImagesToVault(tab.view).catch((error) => this.logger.error('Save all images failed', error as Error));
            },
          },
          {
            label: 'Saved Media (Vault)',
            click: () => send('open-vault-media'),
          },
          {
            label: 'Lock Vault',
            accelerator: 'CmdOrCtrl+Alt+L',
            click: () => {
              this.onLockVault().catch((error) => this.logger.error('Lock vault failed', error as Error));
            },
          },
          { type: 'separator' },
          {
            label: 'Clear Browsing Data...',
            click: () => send('open-settings', 'privacy'),
          },
        ],
      },

      // Window
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          ...(isMac ? [
            { type: 'separator' as const },
            { role: 'front' as const },
          ] : [
            { role: 'close' as const },
          ]),
        ],
      },

      // Help
      {
        label: 'Help',
        submenu: [
          {
            label: 'Keyboard Shortcuts',
            click: () => send('open-settings', 'shortcuts'),
          },
          { type: 'separator' },
          {
            label: 'About Volary Browser',
            click: () => {
              dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'About Volary Browser',
                message: 'Volary Browser',
                detail: `Version ${app.getVersion()}\n\nSecurity-first, privacy-focused web browser.\n\nBuilt with Electron, React, and TypeScript.`,
              });
            },
          },
        ],
      },
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
    this.logger.info('Application menu built');
  }
}
