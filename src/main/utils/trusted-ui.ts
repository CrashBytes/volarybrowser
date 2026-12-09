/**
 * Trusted UI origin
 *
 * The browser chrome (tab strip, address bar, vault dialogs) runs with the
 * preload bridge, which reaches every IPC handler: the vault, extensions,
 * settings, history. Only the app's own page may hold that bridge, so this
 * module answers one question: is this URL the browser's own UI?
 *
 * Production: exactly the bundled index.html (any other file:// URL, such as
 * an HTML file dropped onto the window, is not trusted).
 * Development: the webpack dev server origins from config.
 *
 * @module utils/trusted-ui
 */

import * as path from 'path';
import { pathToFileURL } from 'url';
import { config } from '../config';

/** file:// URL of the bundled UI page (main.js and index.html share dist/). */
export function appIndexUrl(): string {
  return pathToFileURL(path.join(__dirname, 'index.html')).href;
}

export function isTrustedUiUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (config.app.isDevelopment) {
    return config.security.allowedOrigins.includes(parsed.origin);
  }

  if (parsed.protocol !== 'file:') return false;
  // Ignore any #hash or ?query the UI may add.
  parsed.hash = '';
  parsed.search = '';
  return parsed.href === appIndexUrl();
}
