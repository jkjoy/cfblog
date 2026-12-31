import { Hono } from 'hono'
import type { AppEnv } from '../types'
import {
  clearSettingsCache,
  getSiteSettings,
  normalizeGravatarBaseUrl,
  normalizeMediaCdnUrl,
  validatePublicWebhookUrl,
} from '../utils'
import { authMiddleware, requireRole } from '../auth'

const settings = new Hono<AppEnv>()
const SENSITIVE_SETTING_KEYS = new Set([
  'comment_turnstile_secret_key',
  'resend_api_key',
  'webhook_secret'
])

const PUBLIC_SETTING_KEYS = new Set([
  'site_title',
  'site_description',
  'site_keywords',
  'site_author',
  'site_theme',
  'gravatar_base_url',
  'media_cdn_url',
  'home_posts_per_page',
  'comment_turnstile_enabled',
  'comment_turnstile_site_key',
  'site_favicon',
  'site_logo',
  'site_notice',
  'social_telegram',
  'social_x',
  'social_mastodon',
  'social_email',
  'social_qq',
  'site_icp',
  'site_footer_text'
])

const WRITABLE_SETTING_KEYS = new Set([
  ...PUBLIC_SETTING_KEYS,
  ...SENSITIVE_SETTING_KEYS,
  'site_url',
  'admin_email',
  'head_html',
  'comment_moderation_first_comment',
  'comment_rate_limit_seconds',
  'comment_max_links',
  'comment_spam_keywords',
  'mail_notifications_enabled',
  'notify_admin_on_comment',
  'notify_commenter_on_reply',
  'mail_from_name',
  'mail_from_email',
  'webhook_url',
  'webhook_events'
])

function normalizeSettingForSave(key: string, value: unknown): { error?: string; value: string } {
  if (key === 'gravatar_base_url') {
    return { value: normalizeGravatarBaseUrl(value) }
  }
  if (key === 'media_cdn_url') {
    return { value: normalizeMediaCdnUrl(value) }
  }
  if (key === 'webhook_url') {
    const validated = validatePublicWebhookUrl(value)
    if (validated === null) {
      return { error: 'webhook_url must be a valid public HTTPS URL.', value: '' }
    }
    return { value: validated }
  }
  return { value: String(value ?? '') }
}

// 获取所有系统设置（管理员专用，密钥只返回配置状态）
settings.get('/admin', authMiddleware, requireRole('administrator'), async (c) => {
  try {
    const result = await c.env.DB.prepare(`
      SELECT setting_key, setting_value
      FROM site_settings
      ORDER BY setting_key
    `).all()

    // Never send stored credentials back to the browser.
    const settingsObj: Record<string, string> = {}
    for (const row of result.results) {
      const key = row.setting_key as string
      if (SENSITIVE_SETTING_KEYS.has(key)) {
        settingsObj[`${key}_configured`] = String(row.setting_value || '').trim() ? '1' : '0'
        continue
      }
      settingsObj[key] = row.setting_value as string
    }

    return c.json(settingsObj, 200, {
      'Cache-Control': 'private, no-store',
      'Vary': 'Authorization, Cookie'
    })
  } catch (error) {
    console.error('Error fetching settings:', error)
    return c.json({ error: 'Failed to fetch settings' }, 500)
  }
})

// 获取所有系统设置（公开，不含敏感字段，复用内存缓存避免重复查 D1）
settings.get('/', async (c) => {
  try {
    const allSettings = await getSiteSettings(c.env)

    const settingsObj: Record<string, string> = {}
    for (const key of PUBLIC_SETTING_KEYS) {
      if (allSettings[key] !== undefined) {
        settingsObj[key] = String(allSettings[key])
      }
    }

    return c.json(settingsObj, 200, {
      'Cache-Control': 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400'
    })
  } catch (error) {
    console.error('Error fetching settings:', error)
    return c.json({ error: 'Failed to fetch settings' }, 500)
  }
})

// 获取单个公开设置
settings.get('/:key', async (c) => {
  try {
    const key = c.req.param('key')

    if (!PUBLIC_SETTING_KEYS.has(key)) {
      return c.json({ error: 'Setting not found' }, 404)
    }

    const allSettings = await getSiteSettings(c.env)
    if (allSettings[key] === undefined) {
      return c.json({ error: 'Setting not found' }, 404)
    }

    return c.json({
      key,
      value: String(allSettings[key])
    }, 200, {
      'Cache-Control': 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400'
    })
  } catch (error) {
    console.error('Error fetching setting:', error)
    return c.json({ error: 'Failed to fetch setting' }, 500)
  }
})

// 更新系统设置（仅管理员）
settings.put('/', authMiddleware, requireRole('administrator'), async (c) => {
  try {
    const body = await c.req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Invalid settings payload' }, 400)
    }

    // 批量更新设置（使用 D1 batch 单次往返，且仅允许白名单内的配置键）
    const updates = Object.entries(body)
    const statements: D1PreparedStatement[] = []

    for (const [key, value] of updates) {
      if (!WRITABLE_SETTING_KEYS.has(key)) {
        continue
      }
      if (SENSITIVE_SETTING_KEYS.has(key) && !String(value || '').trim()) {
        continue
      }

      const normalized = normalizeSettingForSave(key, value)
      if (normalized.error) {
        return c.json({ error: normalized.error }, 400)
      }

      statements.push(
        c.env.DB.prepare(`
          INSERT INTO site_settings (setting_key, setting_value, updated_at)
          VALUES (?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(setting_key) DO UPDATE SET
            setting_value = excluded.setting_value,
            updated_at = CURRENT_TIMESTAMP
        `).bind(key, normalized.value)
      )
    }

    if (statements.length > 0) {
      await c.env.DB.batch(statements)
    }

    // Clear settings cache
    clearSettingsCache()

    return c.json({
      success: true,
      message: 'Settings updated successfully'
    })
  } catch (error) {
    console.error('Error updating settings:', error)
    return c.json({ error: 'Failed to update settings' }, 500)
  }
})

// 更新单个设置（仅管理员）
settings.put('/:key', authMiddleware, requireRole('administrator'), async (c) => {
  try {
    const key = c.req.param('key') || ''
    if (!WRITABLE_SETTING_KEYS.has(key)) {
      return c.json({ error: 'Unknown or protected setting key' }, 400)
    }
    const { value } = await c.req.json()
    if (SENSITIVE_SETTING_KEYS.has(key) && !String(value || '').trim()) {
      return c.json({ error: 'Sensitive settings cannot be replaced with an empty value' }, 400)
    }

    const normalized = normalizeSettingForSave(key, value)
    if (normalized.error) {
      return c.json({ error: normalized.error }, 400)
    }

    await c.env.DB.prepare(`
      INSERT INTO site_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at = CURRENT_TIMESTAMP
    `).bind(key, normalized.value).run()

    // Clear settings cache
    clearSettingsCache()

    return c.json({
      success: true,
      key,
      value: SENSITIVE_SETTING_KEYS.has(key) ? undefined : normalized.value,
      configured: SENSITIVE_SETTING_KEYS.has(key) ? !!String(normalized.value || '').trim() : undefined
    })
  } catch (error) {
    console.error('Error updating setting:', error)
    return c.json({ error: 'Failed to update setting' }, 500)
  }
})

export default settings
