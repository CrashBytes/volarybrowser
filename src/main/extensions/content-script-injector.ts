/**
 * Content Script Injector
 *
 * Injects extension content scripts (CSS and JS) into web pages
 * when the URL matches the extension's content_scripts patterns.
 *
 * @module extensions/content-script-injector
 */

import { WebContents } from 'electron';
import { promises as fs } from 'fs';
import * as path from 'path';
import { LoadedExtension, ContentScriptConfig } from '../../../core/extensions/types';
import { ILogger } from '../types';
import { LoggerFactory } from '../utils/logger';

export class ContentScriptInjector {
  private logger: ILogger;
  private extensions: Map<string, LoadedExtension> = new Map();

  constructor() {
    this.logger = LoggerFactory.create('ContentScriptInjector');
  }

  registerExtension(extension: LoadedExtension): void {
    this.extensions.set(extension.id, extension);
  }

  unregisterExtension(extensionId: string): void {
    this.extensions.delete(extensionId);
  }

  /**
   * Inject matching content scripts for a URL into webContents
   */
  async injectForUrl(webContents: WebContents, url: string): Promise<void> {
    for (const [, extension] of this.extensions) {
      if (!extension.enabled || !extension.manifest.content_scripts) continue;

      for (const config of extension.manifest.content_scripts) {
        if (this.matchesPattern(url, config.matches, config.exclude_matches)) {
          await this.injectContentScript(webContents, extension, config);
        }
      }
    }
  }

  private async injectContentScript(
    webContents: WebContents,
    extension: LoadedExtension,
    config: ContentScriptConfig,
  ): Promise<void> {
    // Inject CSS files
    for (const cssFile of config.css || []) {
      try {
        const cssPath = resolveInside(extension.path, cssFile);
        const css = await fs.readFile(cssPath, 'utf-8');
        await webContents.insertCSS(css);
        this.logger.debug('Injected CSS', { extension: extension.manifest.name, file: cssFile });
      } catch (error) {
        this.logger.error('Failed to inject CSS', error as Error, {
          extension: extension.manifest.name,
          file: cssFile,
        });
      }
    }

    // Inject JS files
    for (const jsFile of config.js || []) {
      try {
        const jsPath = resolveInside(extension.path, jsFile);
        const js = await fs.readFile(jsPath, 'utf-8');
        await webContents.executeJavaScript(js);
        this.logger.debug('Injected JS', { extension: extension.manifest.name, file: jsFile });
      } catch (error) {
        this.logger.error('Failed to inject JS', error as Error, {
          extension: extension.manifest.name,
          file: jsFile,
        });
      }
    }
  }

  /**
   * Check if URL matches any of the given patterns
   */
  private matchesPattern(url: string, matches: string[], excludeMatches?: string[]): boolean {
    const isMatch = matches.some((pattern) => this.urlMatchesPattern(url, pattern));
    if (!isMatch) return false;

    if (excludeMatches) {
      const isExcluded = excludeMatches.some((pattern) => this.urlMatchesPattern(url, pattern));
      if (isExcluded) return false;
    }

    return true;
  }

  /**
   * Match a URL against a Chrome extension match pattern
   * (https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns).
   *
   * Patterns: <all_urls>, *://*.example.com/*, https://example.com/*
   *
   * Scheme, host and path are matched separately, so a host wildcard cannot
   * spill into the path or query (`*.example.com` must not match
   * `https://evil.test/?.example.com`).
   */
  private urlMatchesPattern(url: string, pattern: string): boolean {
    return urlMatchesPattern(url, pattern);
  }
}

const WEB_SCHEMES = new Set(['http', 'https']);

export function urlMatchesPattern(url: string, pattern: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.slice(0, -1);
  if (!WEB_SCHEMES.has(scheme)) return false;

  if (pattern === '<all_urls>') return true;

  const m = /^(\*|https?):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)$/.exec(pattern);
  if (!m) return false;
  const [, patScheme, patHost, patPath] = m as unknown as [string, string, string, string];

  if (patScheme !== '*' && patScheme !== scheme) return false;

  const host = parsed.hostname.toLowerCase();
  if (patHost !== '*') {
    if (patHost.startsWith('*.')) {
      const base = patHost.slice(2).toLowerCase();
      if (host !== base && !host.endsWith(`.${base}`)) return false;
    } else if (host !== patHost.toLowerCase()) {
      return false;
    }
  }

  const pathRegex = new RegExp(
    '^' + patPath.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$',
  );
  return pathRegex.test(parsed.pathname + parsed.search);
}

/** Resolve a manifest-relative file, refusing paths that leave the extension. */
function resolveInside(root: string, file: string): string {
  const base = path.resolve(root);
  const full = path.resolve(base, file);
  const rel = path.relative(base, full);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Content script path escapes the extension: ${file}`);
  }
  return full;
}
