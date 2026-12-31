import { Hono } from 'hono';
import type { AppEnv, Media } from '../types';
import {
  formatMediaResponse,
  buildPaginationHeaders,
  createWPError,
  getSiteSettings,
  isValidPositiveId,
  normalizeMediaCdnUrl,
  parsePageParam,
  parsePerPageParam
} from '../utils';
import { authMiddleware, requireRole } from '../auth';

const media = new Hono<AppEnv>();
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
};

interface UploadedFileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  name: string;
  size: number;
  slice?: (start?: number, end?: number) => Blob;
  stream?: () => ReadableStream<Uint8Array>;
  type: string;
}

function matchesFileSignature(mimeType: string, bytes: Uint8Array): boolean {
  if (bytes.length < 4) {
    return false;
  }

  switch (mimeType) {
    case 'image/jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/png':
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case 'image/gif':
      return (
        bytes.length >= 6 &&
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      );
    case 'image/webp':
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      );
    case 'video/mp4':
      return (
        bytes.length >= 8 &&
        bytes[4] === 0x66 &&
        bytes[5] === 0x74 &&
        bytes[6] === 0x79 &&
        bytes[7] === 0x70
      );
    case 'video/webm':
      return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    case 'application/pdf':
      return (
        bytes.length >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
      );
    default:
      return false;
  }
}

// GET /wp/v2/media - List media
media.get('/', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 10);
    const author = c.req.query('author');
    const parent = c.req.query('parent');
    const mediaType = c.req.query('media_type');
    const mimeType = c.req.query('mime_type');
    const search = c.req.query('search')?.trim();

    const offset = (page - 1) * perPage;
    const filters: string[] = [];
    const filterParams: Array<string | number> = [];

    if (author) {
      filters.push('author_id = ?');
      filterParams.push(parseInt(author));
    }

    if (parent) {
      // This would be for attached media to posts
      filters.push('id IN (SELECT CAST(meta_value AS INTEGER) FROM post_meta WHERE meta_key = "_thumbnail_id" AND post_id = ?)');
      filterParams.push(parseInt(parent));
    }

    if (mediaType) {
      filters.push('file_type = ?');
      filterParams.push(mediaType);
    }

    if (mimeType) {
      filters.push('mime_type = ?');
      filterParams.push(mimeType);
    }

    if (search) {
      filters.push(`(
        title LIKE ? COLLATE NOCASE OR
        filename LIKE ? COLLATE NOCASE OR
        COALESCE(alt_text, '') LIKE ? COLLATE NOCASE OR
        COALESCE(caption, '') LIKE ? COLLATE NOCASE OR
        COALESCE(description, '') LIKE ? COLLATE NOCASE
      )`);
      const pattern = `%${search}%`;
      filterParams.push(pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    let query = `SELECT * FROM media${whereClause}`;
    query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    const params = [...filterParams, perPage, offset];

    const result = await c.env.DB.prepare(query).bind(...params).all<Media>();

    const countResult = await c.env.DB.prepare(`SELECT COUNT(*) as count FROM media${whereClause}`)
      .bind(...filterParams)
      .first<{ count: number }>();
    const totalItems = countResult?.count || 0;

    const formattedMedia = result.results.map((m) =>
      formatMediaResponse(m, baseUrl, settings.media_cdn_url)
    );

    // Add pagination headers
    const headers = buildPaginationHeaders(
      page,
      perPage,
      totalItems,
      `${baseUrl}/wp-json/wp/v2/media`
    );

    return c.json(formattedMedia, 200, headers);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// GET /wp/v2/media/:id - Get single media
media.get('/:id', async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const id = parseInt(c.req.param('id') || '', 10);
    if (!isValidPositiveId(id)) {
      return createWPError('rest_post_invalid_id', 'Invalid media ID.', 404);
    }

    const mediaItem = await c.env.DB.prepare('SELECT * FROM media WHERE id = ?')
      .bind(id)
      .first<Media>();

    if (!mediaItem) {
      return createWPError('rest_post_invalid_id', 'Invalid media ID.', 404);
    }

    return c.json(formatMediaResponse(mediaItem, baseUrl, settings.media_cdn_url), 200, {
      'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
    });
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// POST /wp/v2/media - Upload media
media.post('/', authMiddleware, requireRole('administrator', 'editor', 'author'), async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user');

    // Get the uploaded file from the request
    const formData = await c.req.formData();
    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string') {
      return createWPError('rest_invalid_param', 'File is required.', 400);
    }
    const file = fileEntry as unknown as UploadedFileLike;

    const title = (formData.get('title') as string) || file.name;
    const altText = (formData.get('alt_text') as string) || '';
    const caption = (formData.get('caption') as string) || '';
    const description = (formData.get('description') as string) || '';

    // Validate file MIME against strict whitelist
    const extension = ALLOWED_MIME_EXTENSIONS[file.type];
    if (!extension) {
      return createWPError(
        'rest_invalid_file_type',
        'Sorry, this file type is not permitted for security reasons.',
        400
      );
    }

    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
      return createWPError(
        'rest_invalid_file_size',
        'File size must be greater than 0 and no larger than 10 MB.',
        400
      );
    }

    // Verify file magic bytes match the declared MIME type (prevents forged HTML/SVG uploads)
    let bufferedPayload: ArrayBuffer | null = null;
    let headerBytes: Uint8Array;
    if (typeof file.slice === 'function') {
      headerBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    } else {
      bufferedPayload = await file.arrayBuffer();
      headerBytes = new Uint8Array(bufferedPayload.slice(0, 16));
    }

    if (!matchesFileSignature(file.type, headerBytes)) {
      return createWPError(
        'rest_invalid_file_type',
        'File content does not match its declared media type.',
        400
      );
    }

    // Generate unique filename using Web Crypto and the MIME-derived safe extension
    const timestamp = Date.now();
    const randomStr = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const filename = `${timestamp}-${randomStr}.${extension}`;
    const r2Key = `uploads/${new Date().getFullYear()}/${String(new Date().getMonth() + 1).padStart(2, '0')}/${filename}`;

    // Stream upload to R2 when available to avoid buffering up to 10 MB in Worker memory
    const payload = bufferedPayload ?? (typeof file.stream === 'function' ? file.stream() : await file.arrayBuffer());
    await c.env.MEDIA.put(r2Key, payload, {
      httpMetadata: {
        contentType: file.type
      }
    });

    // Keep media references portable when the site domain changes.
    const url = `/media/${r2Key}`;

    // Determine file type and dimensions
    let fileType = 'file';
    let width: number | null = null;
    let height: number | null = null;

    if (file.type.startsWith('image/')) {
      fileType = 'image';
      // In a real implementation, you would extract image dimensions here
      // This might require using an image processing library
    } else if (file.type.startsWith('video/')) {
      fileType = 'video';
    } else if (file.type.startsWith('audio/')) {
      fileType = 'audio';
    }

    const now = new Date().toISOString();

    // Save to database
    const result = await c.env.DB.prepare(
      `INSERT INTO media (title, filename, file_type, file_size, mime_type, r2_key, url, alt_text, caption, description, width, height, author_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        title,
        filename,
        fileType,
        file.size,
        file.type,
        r2Key,
        url,
        altText,
        caption,
        description,
        width,
        height,
        user.userId,
        now
      )
      .run();

    const mediaId = result.meta.last_row_id;

    // Get created media
    const createdMedia = await c.env.DB.prepare('SELECT * FROM media WHERE id = ?')
      .bind(mediaId)
      .first<Media>();

    return c.json(formatMediaResponse(createdMedia!, baseUrl, settings.media_cdn_url), 201);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// PUT /wp/v2/media/:id - Update media
media.put('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user');
    const id = parseInt(c.req.param('id') || '');

    // Check if media exists
    const existingMedia = await c.env.DB.prepare('SELECT * FROM media WHERE id = ?')
      .bind(id)
      .first<Media>();

    if (!existingMedia) {
      return createWPError('rest_post_invalid_id', 'Invalid media ID.', 404);
    }

    // Check permissions - only author or admin can edit
    if (
      existingMedia.author_id !== user.userId &&
      user.role !== 'administrator' &&
      user.role !== 'editor'
    ) {
      return createWPError(
        'rest_cannot_edit',
        'Sorry, you are not allowed to edit this media.',
        403
      );
    }

    const body = await c.req.json();
    const { title, alt_text, caption, description } = body;

    // Build update query dynamically to avoid undefined values
    const updates: string[] = [];
    const params: any[] = [];

    if (title !== undefined) {
      updates.push('title = ?');
      params.push(title);
    }

    if (alt_text !== undefined) {
      updates.push('alt_text = ?');
      params.push(alt_text);
    }

    if (caption !== undefined) {
      updates.push('caption = ?');
      params.push(caption);
    }

    if (description !== undefined) {
      updates.push('description = ?');
      params.push(description);
    }

    // If no fields to update, return current media
    if (updates.length === 0) {
      return c.json(formatMediaResponse(existingMedia, baseUrl, settings.media_cdn_url));
    }

    const updateQuery = `UPDATE media SET ${updates.join(', ')} WHERE id = ?`;
    params.push(id);

    await c.env.DB.prepare(updateQuery).bind(...params).run();

    // Get updated media
    const updatedMedia = await c.env.DB.prepare('SELECT * FROM media WHERE id = ?')
      .bind(id)
      .first<Media>();

    if (!updatedMedia) {
      return createWPError('rest_post_invalid_id', 'Invalid media ID.', 404);
    }

    return c.json(formatMediaResponse(updatedMedia, baseUrl, settings.media_cdn_url));
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// DELETE /wp/v2/media/:id - Delete media
media.delete('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user');
    const id = parseInt(c.req.param('id') || '');
    const force = c.req.query('force') === 'true';

    // Check if media exists
    const mediaItem = await c.env.DB.prepare('SELECT * FROM media WHERE id = ?')
      .bind(id)
      .first<Media>();

    if (!mediaItem) {
      return createWPError('rest_post_invalid_id', 'Invalid media ID.', 404);
    }

    // Check permissions
    if (
      mediaItem.author_id !== user.userId &&
      user.role !== 'administrator' &&
      user.role !== 'editor'
    ) {
      return createWPError(
        'rest_cannot_delete',
        'Sorry, you are not allowed to delete this media.',
        403
      );
    }

    if (force) {
      // Delete from R2
      await c.env.MEDIA.delete(mediaItem.r2_key);

      // Delete from database
      await c.env.DB.prepare('DELETE FROM media WHERE id = ?').bind(id).run();

      return c.json({ deleted: true, previous: formatMediaResponse(mediaItem, baseUrl, settings.media_cdn_url) });
    } else {
      return createWPError(
        'rest_trash_not_supported',
        'Media does not support trashing. Set force=true to delete.',
        501
      );
    }
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// GET /wp-json/wp/v2/media/uploads/* - Serve media files from R2 (with CDN redirect & active-content isolation)
media.get('/uploads/*', async (c) => {
  try {
    const path = c.req.path.replace('/wp-json/wp/v2/media/', '');
    if (!path || path.includes('..') || path.includes('\\') || path.includes('\0')) {
      return createWPError('not_found', 'File not found.', 404);
    }

    if (c.env.DB) {
      const settings = await getSiteSettings(c.env);
      const cdnBase = normalizeMediaCdnUrl(settings.media_cdn_url);
      if (cdnBase) {
        const requestOrigin = new URL(c.req.url).origin;
        const cdnOrigin = new URL(cdnBase).origin;
        if (cdnOrigin !== requestOrigin) {
          return new Response(null, {
            status: 301,
            headers: {
              Location: `${cdnBase}/${path}`,
              'Cache-Control': 'public, max-age=86400, s-maxage=604800',
            },
          });
        }
      }
    }

    const object = await c.env.MEDIA.get(path, {
      onlyIf: c.req.raw.headers,
    });

    if (!object) {
      return createWPError('not_found', 'File not found.', 404);
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    const contentType = headers.get('content-type') || object.httpMetadata?.contentType || 'application/octet-stream';
    headers.set('content-type', contentType);
    if (object.httpEtag) {
      headers.set('etag', object.httpEtag);
    }
    headers.set('cache-control', 'public, max-age=31536000, immutable');
    if (!contentType.startsWith('image/') && !contentType.startsWith('video/') && !contentType.startsWith('audio/')) {
      headers.set('content-disposition', 'attachment');
      headers.set('content-security-policy', 'sandbox');
    }

    if (!('body' in object) || !object.body) {
      return new Response(null, { status: 304, headers });
    }

    return new Response(object.body, {
      headers
    });
  } catch (error: any) {
    console.error('Error serving media file:', error);
    return createWPError('server_error', 'Internal server error.', 500);
  }
});

export default media;
