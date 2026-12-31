import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/index';
import { normalizeSiteTheme } from '../src/public-site';
import { clearSettingsCache } from '../src/utils';
import { createSqliteEnv, type SqliteEnv } from './helpers/sqlite-env';

describe('public-site theme selection', () => {
  it.each(['classic', 'minimal', 'editorial', 'magazine'] as const)('accepts the built-in %s theme', (theme) => {
    expect(normalizeSiteTheme(theme)).toBe(theme);
  });

  it('falls back to classic for missing or unknown themes', () => {
    expect(normalizeSiteTheme(undefined)).toBe('classic');
    expect(normalizeSiteTheme('custom-css')).toBe('classic');
  });
});

describe('public-site comment section markup', () => {
  let fixture: SqliteEnv | null = null;

  afterEach(async () => {
    clearSettingsCache();
    if (fixture) {
      await fixture.close();
      fixture = null;
    }
  });

  it('renders unified article comments with count, nested reply context, and form', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    fixture.sqlite.exec(`
      INSERT OR REPLACE INTO site_settings (setting_key, setting_value)
      VALUES ('admin_email', 'admin@example.com');
      INSERT INTO posts (id, title, slug, content, author_id, status, post_type, published_at)
      VALUES (1, '测试文章', 'test-post', '正文内容', 1, 'publish', 'post', '2026-12-01T10:00:00Z');
      INSERT INTO comments (id, post_id, parent_id, author_name, author_email, content, status, user_id, created_at)
      VALUES
        (1, 1, 0, '访客甲', 'guest@example.com', '第一条评论', 'approved', NULL, '2026-12-02T10:00:00Z'),
        (2, 1, 1, '站长', 'admin@example.com', '感谢留言！', 'approved', 1, '2026-12-02T11:00:00Z');
    `);

    const response = await app.request('https://blog.example/test-post', {}, fixture.env, fixture.executionCtx);
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain('class="vh-page-section vh-comments-section" id="comments"');
    expect(html).toContain('aria-label="共 2 条评论">2</span>');
    expect(html).toContain('data-comment-jump="post-comment-form-1"');
    expect(html).toContain('<span class="comment-author-badge">博主</span>');
    expect(html).toContain('<span class="comment-reply-target">回复 <em>@访客甲</em></span>');
    expect(html).toContain('class="comment-reply-cancel" data-comment-reply-cancel');
    expect(html).toContain('class="comment-submit-button" data-comment-submit');
  });

  it('renders compact moment comments and empty state cleanly', async () => {
    fixture = await createSqliteEnv();
    fixture.insertUser(1, 'administrator');
    fixture.sqlite.exec(`
      INSERT INTO moments (id, content, author_id, status, created_at)
      VALUES (1, '一条新动态', 1, 'publish', '2026-12-02T10:00:00Z');
    `);

    const response = await app.request('https://blog.example/talking', {}, fixture.env, fixture.executionCtx);
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain('class="vh-comment-list vh-comment-list--compact moment-comment-list"');
    expect(html).toContain('class="vh-comment-empty is-compact"');
    expect(html).toContain('class="vh-comment-form is-compact"');
  });
});
