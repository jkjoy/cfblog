import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { generateToken } from '../src/auth';
import { fetchDashboardStats } from '../admin/src/api/dashboard';
import { buildEdgeCacheRequest, PUBLIC_ASSET_VERSION } from '../src/public-site/cache';
import {
  buildMediaPublicUrl,
  clearSettingsCache,
  normalizeMediaCdnUrl,
  rewriteHtmlMediaUrls,
  rewriteMediaUrl,
} from '../src/utils';
import type { Env, User } from '../src/types';

const JWT_SECRET = 'test-secret-with-at-least-32-random-looking-characters-123456';
const admin: User = {
  id: 1,
  username: 'admin',
  email: 'admin@example.com',
  password: undefined,
  display_name: 'Admin',
  role: 'administrator',
  status: 'active',
  registered_at: '2026-01-01T00:00:00.000Z',
  last_login: null,
  avatar_url: null,
  bio: null,
  token_version: 0,
};

describe('v2.1.0 request reduction, caching, and media CDN', () => {
  beforeEach(() => {
    clearSettingsCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('strips tracking query parameters and embeds cache version in edge cache keys', () => {
    const req = buildEdgeCacheRequest('https://blog.example/?page=2&utm_source=twitter&fbclid=abc', ['page'], 'v42');
    expect(req.url).toBe('https://blog.example/?page=2&__cv=v42');

    const rootReq = buildEdgeCacheRequest('https://blog.example/my-post?spm=123', [], 'v42');
    expect(rootReq.url).toBe('https://blog.example/my-post?__cv=v42');
  });

  it('serves /media/* with ETag, immutable cache headers, and 304 conditional support', async () => {
    const env = {
      MEDIA: {
        async get(_key: string, options?: { onlyIf?: Headers }) {
          const ifNoneMatch = options?.onlyIf?.get('if-none-match');
          if (ifNoneMatch === '"etag-123"') {
            return {
              httpEtag: '"etag-123"',
              httpMetadata: { contentType: 'image/webp' },
              writeHttpMetadata(headers: Headers) {
                headers.set('content-type', 'image/webp');
              },
            };
          }
          return {
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
                controller.close();
              },
            }),
            httpEtag: '"etag-123"',
            httpMetadata: { contentType: 'image/webp' },
            writeHttpMetadata(headers: Headers) {
              headers.set('content-type', 'image/webp');
            },
          };
        },
      },
    } as unknown as Env;

    const fullRes = await app.request('https://blog.example/media/uploads/2026/12/test.webp', {}, env);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('etag')).toBe('"etag-123"');
    expect(fullRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const notModifiedRes = await app.request(
      'https://blog.example/media/uploads/2026/12/test.webp',
      { headers: { 'If-None-Match': '"etag-123"' } },
      env,
    );
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers.get('etag')).toBe('"etag-123"');
  });

  it('returns aggregated dashboard stats in a single D1 query and fetchDashboardStats uses 1 request', async () => {
    const token = await generateToken(admin, JWT_SECRET);
    const sqlQueries: string[] = [];

    const env = {
      JWT_SECRET,
      DB: {
        prepare(sql: string) {
          sqlQueries.push(sql.replace(/\s+/g, ' ').trim());
          const statement = {
            bind() {
              return statement;
            },
            async first() {
              if (sql.includes('FROM users WHERE id = ?')) {
                return admin;
              }
              return {
                posts: 42,
                pages: 4,
                comments: 19,
                categories: 6,
                tags: 15,
                media: 88,
                links: 12,
                users: 2,
                moments: 27,
              };
            },
          };
          return statement;
        },
      },
    } as unknown as Env;

    const response = await app.request(
      'https://blog.example/wp-json/wp/v2/stats',
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');

    const body = await response.json();
    expect(body).toEqual({
      posts: 42,
      pages: 4,
      comments: 19,
      categories: 6,
      tags: 15,
      media: 88,
      links: 12,
      users: 2,
      moments: 27,
    });
    expect(sqlQueries).toHaveLength(2);

    const fetchMock = vi.fn(async (input: string) => {
      expect(input).toContain('/stats');
      return Response.json(body);
    });
    vi.stubGlobal('fetch', fetchMock);
    const adminResult = await fetchDashboardStats('administrator', token);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adminResult.failedKeys).toEqual([]);
    expect(adminResult.counts.posts).toBe(42);
    expect(adminResult.counts.comments).toBe(19);
  });

  it('sets public Cache-Control, renders static v5 assets and native lazy images, and bypasses cache for authed users', async () => {
    const env = {
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() {
              return statement;
            },
            async first() {
              return { count: 0 };
            },
            async all() {
              if (sql.includes('FROM site_settings')) {
                return {
                  results: [
                    { setting_key: 'site_title', setting_value: 'Test Blog' },
                    { setting_key: 'site_url', setting_value: 'https://blog.example' },
                  ],
                };
              }
              return { results: [] };
            },
          };
          return statement;
        },
      },
    } as unknown as Env;

    const homeRes = await app.request('https://blog.example/', {}, env);
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get('cache-control')).toContain('public, max-age=60');
    const html = await homeRes.text();
    expect(html).not.toContain('data-vh-lz-src');
    expect(html).toContain(`/_cfblog/style.css?v=${PUBLIC_ASSET_VERSION}`);
    expect(html).toContain(`/_cfblog/app.js?v=${PUBLIC_ASSET_VERSION}`);

    const authedHomeRes = await app.request(
      'https://blog.example/',
      { headers: { Cookie: 'auth_token=fake-session' } },
      env,
    );
    expect(authedHomeRes.status).toBe(200);
    expect(authedHomeRes.headers.get('cache-control')).toBe('private, no-store');
  });

  it('rewrites media URLs and redirects /media/* when media_cdn_url is configured', async () => {
    expect(normalizeMediaCdnUrl('https://media.example.com///')).toBe('https://media.example.com');
    expect(normalizeMediaCdnUrl('javascript:alert(1)')).toBe('');
    expect(buildMediaPublicUrl('uploads/2026/12/a.webp', 'https://media.example.com/')).toBe(
      'https://media.example.com/uploads/2026/12/a.webp',
    );
    expect(buildMediaPublicUrl('uploads/2026/12/a.webp', '')).toBe('/media/uploads/2026/12/a.webp');
    expect(rewriteMediaUrl('/media/uploads/2026/12/a.webp', 'https://media.example.com')).toBe(
      'https://media.example.com/uploads/2026/12/a.webp',
    );
    expect(
      rewriteHtmlMediaUrls(
        '<p><img src="/media/uploads/2026/12/a.webp" loading="lazy"><a href="/media/uploads/2026/12/doc.pdf">PDF</a></p>',
        'https://media.example.com',
      ),
    ).toBe(
      '<p><img src="https://media.example.com/uploads/2026/12/a.webp" loading="lazy"><a href="https://media.example.com/uploads/2026/12/doc.pdf">PDF</a></p>',
    );

    const env = {
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() {
              return statement;
            },
            async all() {
              if (sql.includes('FROM site_settings')) {
                return {
                  results: [
                    { setting_key: 'site_title', setting_value: 'Test Blog' },
                    { setting_key: 'site_url', setting_value: 'https://blog.example' },
                    { setting_key: 'media_cdn_url', setting_value: 'https://media.example.com/' },
                  ],
                };
              }
              return { results: [] };
            },
          };
          return statement;
        },
      },
    } as unknown as Env;

    const redirectRes = await app.request('https://blog.example/media/uploads/2026/12/a.webp', {}, env);
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.get('location')).toBe('https://media.example.com/uploads/2026/12/a.webp');
    expect(redirectRes.headers.get('cache-control')).toBe('public, max-age=86400, s-maxage=604800');
  });
});
