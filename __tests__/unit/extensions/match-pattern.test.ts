import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { urlMatchesPattern } from '../../../src/main/extensions/content-script-injector';

describe('urlMatchesPattern', () => {
  it('matches <all_urls> only for web pages', () => {
    expect(urlMatchesPattern('https://a.com/', '<all_urls>')).toBe(true);
    expect(urlMatchesPattern('file:///etc/passwd', '<all_urls>')).toBe(false);
  });

  it('matches scheme wildcard and subdomain wildcard', () => {
    const p = '*://*.example.com/*';
    expect(urlMatchesPattern('https://example.com/', p)).toBe(true);
    expect(urlMatchesPattern('http://www.example.com/x?y=1', p)).toBe(true);
  });

  it('does not let a host wildcard spill into other hosts or the path', () => {
    const p = '*://*.example.com/*';
    expect(urlMatchesPattern('https://evil.test/?.example.com/', p)).toBe(false);
    expect(urlMatchesPattern('https://evilexample.com/', p)).toBe(false);
    expect(urlMatchesPattern('https://example.com.evil.test/', p)).toBe(false);
  });

  it('matches exact scheme and host with a path wildcard', () => {
    const p = 'https://example.com/docs/*';
    expect(urlMatchesPattern('https://example.com/docs/a', p)).toBe(true);
    expect(urlMatchesPattern('http://example.com/docs/a', p)).toBe(false);
    expect(urlMatchesPattern('https://example.com/other', p)).toBe(false);
    expect(urlMatchesPattern('https://exampleXcom/docs/a', p)).toBe(false);
  });

  it('rejects malformed patterns', () => {
    expect(urlMatchesPattern('https://a.com/', 'a.com')).toBe(false);
    expect(urlMatchesPattern('https://a.com/', 'ftp://a.com/*')).toBe(false);
  });
});
