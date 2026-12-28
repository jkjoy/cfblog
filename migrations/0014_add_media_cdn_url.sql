-- Migration: Add optional R2 / CDN public base URL for media files

INSERT OR IGNORE INTO site_settings (setting_key, setting_value)
VALUES ('media_cdn_url', '');
