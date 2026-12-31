import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/index';
import { generateToken } from '../src/auth';
import settings from '../src/routes/settings';
import { clearSettingsCache } from '../src/utils';
import type { AppEnv, Env, User } from '../src/types';
import { createSqliteEnv, type SqliteEnv } from './helpers/sqlite-env';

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
  token_version: 0
};

describe('security-sensitive routes', () => {
  it('returns only configured flags for stored secrets', async () => {
    const token = await generateToken(admin, JWT_SECRET);
    const database = {
      prepare(sql: string) {
        const statement = {
          bind() {
            return statement;
          },
          async first() {
            return admin;
          },
          async all() {
            if (!sql.includes('FROM site_settings')) {
              return { results: [] };
            }
            return {
              results: [
                { setting_key: 'site_title', setting_value: 'CFBlog' },
                { setting_key: 'site_theme', setting_value: 'editorial' },
                { setting_key: 'resend_api_key', setting_value: 'resend-secret' },
                { setting_key: 'comment_turnstile_secret_key', setting_value: 'turnstile-secret' },
                { setting_key: 'webhook_secret', setting_value: 'webhook-secret' }
              ]
            };
          }
        };
        return statement;
      }
    };
    const env = { DB: database, JWT_SECRET } as unknown as Env;
    const routeApp = new Hono<AppEnv>();
    routeApp.route('/settings', settings);
    const response = await routeApp.request('/settings/admin', {
      headers: { Authorization: `Bearer ${token}` }
    }, env);
    const body = await response.json() as Record<string, string>;

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(body.site_title).toBe('CFBlog');
    expect(body.resend_api_key_configured).toBe('1');
    expect(body.comment_turnstile_secret_key_configured).toBe('1');
    expect(body.webhook_secret_configured).toBe('1');
    expect(JSON.stringify(body)).not.toContain('resend-secret');
    expect(JSON.stringify(body)).not.toContain('turnstile-secret');
    expect(JSON.stringify(body)).not.toContain('webhook-secret');

    const publicResponse = await routeApp.request('/settings', {}, env);
    const publicBody = await publicResponse.json() as Record<string, string>;
    expect(publicBody.site_theme).toBe('editorial');
    expect(JSON.stringify(publicBody)).not.toContain('resend-secret');
  });

  it('adds admin security headers and rejects foreign CORS origins', async () => {
    const env = {
      ASSETS: {
        fetch: async () => new Response('<!doctype html><title>Admin</title>', {
          headers: { 'Content-Type': 'text/html' }
        })
      }
    } as unknown as Env;

    const adminResponse = await app.request('https://blog.example/wp-admin', {}, env);
    expect(adminResponse.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(adminResponse.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(adminResponse.headers.get('x-content-type-options')).toBe('nosniff');

    const corsResponse = await app.request('https://blog.example/wp-json/wp/v2', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://attacker.example',
        'Access-Control-Request-Method': 'GET'
      }
    }, env);
    expect(corsResponse.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('security hardening and request quota protections', () => {
  let fixture: SqliteEnv | null = null;

  afterEach(async () => {
    clearSettingsCache();
    if (fixture) {
      await fixture.close();
      fixture = null;
    }
  });

  it('prevents username/email enumeration on closed /users/register', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');

    const response = await app.request(
      'https://blog.example/wp-json/wp/v2/users/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'user1',
          email: 'user1@example.com',
          password: 'a-valid-long-password',
        }),
      },
      fixture.env,
      fixture.executionCtx,
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'registration_closed' });
  });

  it('revokes JWT on logout by incrementing token_version', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    const headers = await fixture.authHeaders(1);

    const before = await app.request('https://blog.example/wp-json/wp/v2/users/me', { headers }, fixture.env, fixture.executionCtx);
    expect(before.status).toBe(200);

    const logoutRes = await app.request(
      'https://blog.example/wp-json/wp/v2/users/logout',
      { method: 'POST', headers },
      fixture.env,
      fixture.executionCtx,
    );
    expect(logoutRes.status).toBe(200);

    const after = await app.request('https://blog.example/wp-json/wp/v2/users/me', { headers }, fixture.env, fixture.executionCtx);
    expect(after.status).toBe(401);
  });

  it('blocks javascript: XSS in comments, guest admin impersonation, honeypot spam writes, and email filter enumeration', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    fixture.sqlite.exec(`
      INSERT OR REPLACE INTO site_settings (setting_key, setting_value)
      VALUES ('admin_email', 'admin@example.com');
      INSERT INTO posts (id, title, slug, content, author_id, status, post_type, published_at)
      VALUES (1, 'Security Post', 'sec-post', 'Hello', 1, 'publish', 'post', '2026-12-01T10:00:00Z');
      INSERT INTO comments (id, post_id, author_name, author_email, author_url, content, status, user_id, created_at)
      VALUES (1, 1, 'Spoofer', 'admin@example.com', 'javascript:alert(1)', 'Injected', 'approved', NULL, '2026-12-02T10:00:00Z');
    `);

    // Reject javascript: author_url at submission
    const xssComment = await app.request(
      'https://blog.example/wp-json/wp/v2/comments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
        body: JSON.stringify({
          post: 1,
          author_name: 'Attacker',
          author_email: 'attacker@example.com',
          author_url: 'javascript:alert(document.domain)',
          content: 'Click my name',
        }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(xssComment.status).toBe(400);

    // Reject guest using admin email
    const spoofAdmin = await app.request(
      'https://blog.example/wp-json/wp/v2/comments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.11' },
        body: JSON.stringify({
          post: 1,
          author_name: 'Fake Admin',
          author_email: 'admin@example.com',
          content: 'I am admin',
        }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(spoofAdmin.status).toBe(403);

    // Drop honeypot without writing to D1
    const honeypotRes = await app.request(
      'https://blog.example/wp-json/wp/v2/comments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.12' },
        body: JSON.stringify({
          post: 1,
          author_name: 'Bot',
          author_email: 'bot@example.com',
          website: 'http://spam.example',
          content: 'Spam content',
        }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(honeypotRes.status).toBe(400);
    expect(fixture.sqlite.prepare('SELECT COUNT(*) AS count FROM comments').get()).toEqual({ count: 1 });

    // Rendered HTML must strip javascript: href and must NOT show admin badge for user_id=NULL row
    const htmlRes = await app.request('https://blog.example/sec-post', {}, fixture.env, fixture.executionCtx);
    const html = await htmlRes.text();
    expect(html).not.toContain('javascript:alert');
    expect(html).not.toContain('<span class="comment-author-badge">博主</span>');

    // RSS feed must not leak admin_email
    const rssRes = await app.request('https://blog.example/rss.xml?view=xml', {}, fixture.env, fixture.executionCtx);
    const rss = await rssRes.text();
    expect(rss).not.toContain('admin@example.com');

    // Anonymous GET /comments must ignore author_email filter (prevents email enumeration)
    const anonFilter = await app.request(
      'https://blog.example/wp-json/wp/v2/comments?author_email=nonexistent@example.com',
      {},
      fixture.env,
      fixture.executionCtx,
    );
    expect(anonFilter.status).toBe(200);
    expect((await anonFilter.json() as unknown[]).length).toBe(1);
  });

  it('rejects private/non-HTTPS webhook URLs and unknown setting keys, and rejects javascript: links', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    const headers = await fixture.authHeaders(1);

    const ssrfRes = await app.request(
      'https://blog.example/wp-json/wp/v2/settings',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: 'http://127.0.0.1:8080/hook' }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(ssrfRes.status).toBe(400);

    const unknownKeyRes = await app.request(
      'https://blog.example/wp-json/wp/v2/settings/public_cache_version',
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'tampered' }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(unknownKeyRes.status).toBe(400);

    const badLinkRes = await app.request(
      'https://blog.example/wp-json/wp/v2/links',
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Evil', url: 'javascript:alert(1)' }),
      },
      fixture.env,
      fixture.executionCtx,
    );
    expect(badLinkRes.status).toBe(400);
  });

  it('rejects forged media uploads by magic bytes and sandboxes served PDFs', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    const headers = await fixture.authHeaders(1);

    const formData = new FormData();
    formData.append('file', new File(['<html><script>alert(1)</script></html>'], 'evil.html', { type: 'image/png' }));

    const uploadRes = await app.request(
      'https://blog.example/wp-json/wp/v2/media',
      { method: 'POST', headers, body: formData },
      fixture.env,
      fixture.executionCtx,
    );
    expect(uploadRes.status).toBe(400);

    const pdfEnv = {
      MEDIA: {
        async get() {
          return {
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('%PDF-1.7'));
                controller.close();
              },
            }),
            httpEtag: '"pdf-1"',
            httpMetadata: { contentType: 'application/pdf' },
            writeHttpMetadata(h: Headers) {
              h.set('content-type', 'application/pdf');
            },
          };
        },
      },
    } as unknown as Env;

    const pdfRes = await app.request('https://blog.example/media/uploads/2026/12/doc.pdf', {}, pdfEnv);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-disposition')).toBe('attachment');
    expect(pdfRes.headers.get('content-security-policy')).toBe('sandbox');
  });

  it('throttles moment likes, blocks unpublished likes, does not bump site cache, and fast-404s scanner probes', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    fixture.sqlite.exec(`
      INSERT OR REPLACE INTO site_settings (setting_key, setting_value)
      VALUES ('public_cache_version', 'v-initial');
      INSERT INTO moments (id, content, author_id, status) VALUES (1, 'Public', 1, 'publish'), (2, 'Draft', 1, 'draft');
    `);

    const draftLike = await app.request(
      'https://blog.example/wp-json/wp/v2/moments/2/like',
      { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.20' } },
      fixture.env,
      fixture.executionCtx,
    );
    expect(draftLike.status).toBe(404);

    const firstLike = await app.request(
      'https://blog.example/wp-json/wp/v2/moments/1/like',
      { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.21' } },
      fixture.env,
      fixture.executionCtx,
    );
    expect(firstLike.status).toBe(200);

    const secondLike = await app.request(
      'https://blog.example/wp-json/wp/v2/moments/1/like',
      { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.21' } },
      fixture.env,
      fixture.executionCtx,
    );
    expect(secondLike.status).toBe(429);

    expect(
      fixture.sqlite.prepare(`SELECT setting_value FROM site_settings WHERE setting_key = 'public_cache_version'`).get(),
    ).toEqual({ setting_value: 'v-initial' });

    // Fast-path scanner probe
    const probeRes = await app.request('https://blog.example/wp-login', {}, fixture.env, fixture.executionCtx);
    expect(probeRes.status).toBe(404);
    expect(probeRes.headers.get('cache-control')).toContain('s-maxage=300');

    // Combined post + search query on categories/tags must not misbind SQL params
    const catRes = await app.request('https://blog.example/wp-json/wp/v2/categories?search=Uncat&post=1', {}, fixture.env, fixture.executionCtx);
    expect(catRes.status).toBe(200);
    const tagRes = await app.request('https://blog.example/wp-json/wp/v2/tags?search=cf&post=1', {}, fixture.env, fixture.executionCtx);
    expect(tagRes.status).toBe(200);
  });
});
