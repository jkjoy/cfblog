import { Hono } from 'hono';
import type { AppEnv, Env, JWTPayload } from '../types';
import {
  buildPaginationHeaders,
  buildGravatarUrl,
  canViewNonPublicContent,
  createWPError,
  getSiteSettings,
  isBotUserAgent,
  isEditorRole,
  isValidPositiveId,
  md5,
  parsePageParam,
  parsePerPageParam,
  parseSqlOrder,
  rewriteMediaUrl,
  sanitizeHttpUrl,
} from '../utils';
import { authMiddleware, optionalAuthMiddleware, requireRole } from '../auth';
import { sendCommentNotifications } from '../mail';
import {
  applyCountDelta,
  getApprovedStatusDelta,
  getRequestIp,
  MAX_COMMENT_AUTHOR_EMAIL_LENGTH,
  MAX_COMMENT_AUTHOR_NAME_LENGTH,
  MAX_COMMENT_AUTHOR_URL_LENGTH,
  MAX_COMMENT_CONTENT_LENGTH,
  moderateCommentSubmission,
} from '../comment-security';
import { bumpPublicCacheVersion, runInBackground } from '../public-site/cache';

const moments = new Hono<AppEnv>();
const LIKE_THROTTLE_MS = 10_000;
const LIKE_THROTTLE_MAX_ENTRIES = 1000;
const recentLikeActions = new Map<string, number>();

function isLikeThrottled(ip: string, momentId: number, action: 'like' | 'unlike'): boolean {
  const now = Date.now();
  const key = `${ip || 'unknown'}:${momentId}:${action}`;
  const last = recentLikeActions.get(key);
  if (last && now - last < LIKE_THROTTLE_MS) {
    return true;
  }
  recentLikeActions.delete(key);
  if (recentLikeActions.size >= LIKE_THROTTLE_MAX_ENTRIES) {
    const oldest = recentLikeActions.keys().next().value;
    if (oldest !== undefined) {
      recentLikeActions.delete(oldest);
    }
  }
  recentLikeActions.set(key, now);
  return false;
}

function getBaseUrl(value: unknown): string {
  return String(value || 'http://localhost:8787').replace(/\/$/, '');
}

function normalizeEmail(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function getMomentNotificationTitle(moment: any): string {
  const preview = String(moment?.content || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return preview ? `[Moment] ${preview}` : '[Moment]';
}

async function getAdminAvatarUrl(adminEmail: unknown, gravatarBaseUrl?: unknown): Promise<string> {
  const normalizedEmail = normalizeEmail(adminEmail);
  if (!normalizedEmail) {
    return '';
  }

  return buildGravatarUrl(await md5(normalizedEmail), 96, gravatarBaseUrl, 'mp');
}

function formatMomentResponse(
  moment: any,
  author: any,
  baseUrl: string,
  adminAvatarUrl = '',
  gravatarBaseUrl?: unknown,
  mediaCdnUrl?: unknown
) {
  const rawMediaUrls = moment.media_urls ? JSON.parse(moment.media_urls) : [];
  const mediaUrls = Array.isArray(rawMediaUrls)
    ? rawMediaUrls.map((url: unknown) => rewriteMediaUrl(url, mediaCdnUrl)).filter(Boolean)
    : [];

  return {
    id: moment.id,
    content: {
      rendered: moment.content,
      raw: moment.content,
    },
    author: author.id,
    author_name: author.display_name || author.username,
    author_avatar:
      rewriteMediaUrl(author.avatar_url, mediaCdnUrl) ||
      adminAvatarUrl ||
      buildGravatarUrl(String(moment.author_id), 96, gravatarBaseUrl, 'mp'),
    status: moment.status,
    media_urls: mediaUrls,
    view_count: moment.view_count || 0,
    like_count: moment.like_count || 0,
    comment_count: moment.comment_count || 0,
    date: moment.created_at,
    date_gmt: moment.created_at,
    modified: moment.updated_at,
    modified_gmt: moment.updated_at,
    _links: {
      self: [{ href: `${baseUrl}/wp-json/wp/v2/moments/${moment.id}` }],
      author: [{ href: `${baseUrl}/wp-json/wp/v2/users/${author.id}` }],
      comments: [{ href: `${baseUrl}/wp-json/wp/v2/moments/${moment.id}/comments` }],
    },
  };
}

function formatMomentCommentResponse(comment: any, baseUrl: string, isAdmin = false) {
  const response: any = {
    id: comment.id,
    moment: comment.moment_id,
    parent: comment.parent_id || 0,
    author: comment.user_id || 0,
    author_name: comment.author_name,
    author_url: comment.author_url || '',
    date: comment.created_at,
    date_gmt: comment.created_at,
    content: {
      rendered: comment.content,
    },
    link: `${baseUrl}/talking#moment-comment-${comment.id}`,
    status: comment.status,
    type: 'moment_comment',
  };

  if (comment.moment_preview) {
    response.post_title = `[动态] ${comment.moment_preview}`;
  }

  if (isAdmin) {
    response.author_email = comment.author_email || '';
    response.author_ip = comment.author_ip || '';
  }

  return response;
}

function getClientIp(c: any): string {
  return getRequestIp(c);
}

async function getMomentOr404(env: Env, id: number): Promise<any | null> {
  return env.DB.prepare('SELECT * FROM moments WHERE id = ?').bind(id).first();
}

// GET /wp/v2/moments - List moments
moments.get('/', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const adminAvatarUrl = await getAdminAvatarUrl(
      settings?.admin_email,
      settings?.gravatar_base_url
    );

    const user = (c as any).get('user') as JWTPayload | undefined;
    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 10);
    const status = c.req.query('status') || 'publish';
    const author = c.req.query('author');
    const search = String(c.req.query('search') || '').trim();
    const order = parseSqlOrder(c.req.query('order'), 'DESC');
    const includeAllStatuses = status === 'all';

    if (!['all', 'publish', 'draft', 'trash'].includes(status)) {
      return createWPError('rest_invalid_param', 'Invalid status.', 400);
    }

    if ((includeAllStatuses || status !== 'publish') && !user) {
      return createWPError('rest_not_logged_in', 'You are not currently logged in.', 401);
    }

    const offset = (page - 1) * perPage;

    const filters: string[] = [];
    const filterParams: any[] = [];

    if (status && !includeAllStatuses) {
      filters.push('m.status = ?');
      filterParams.push(status);
    }

    if (user && (includeAllStatuses || status !== 'publish') && !isEditorRole(user)) {
      filters.push('m.author_id = ?');
      filterParams.push(user.userId);
    }

    if (author) {
      filters.push('m.author_id = ?');
      filterParams.push(parseInt(author));
    }

    if (search) {
      filters.push('m.content LIKE ?');
      filterParams.push(`%${search}%`);
    }

    const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const query = `
      SELECT m.*, u.id AS u_id, u.username AS u_username, u.display_name AS u_display_name, u.avatar_url AS u_avatar_url
      FROM moments m
      LEFT JOIN users u ON u.id = m.author_id
      ${whereClause}
      ORDER BY m.created_at ${order}
      LIMIT ? OFFSET ?
    `;
    const countQuery = `SELECT COUNT(*) as total FROM moments m ${whereClause}`;

    const [result, countResult] = await Promise.all([
      c.env.DB.prepare(query).bind(...filterParams, perPage, offset).all(),
      c.env.DB.prepare(countQuery).bind(...filterParams).first<{ total: number }>()
    ]);
    const total = Number(countResult?.total || 0);

    const formattedMoments = (result.results || []).map((moment: any) => {
      const authorRecord = {
        id: moment.u_id ?? moment.author_id,
        username: moment.u_username ?? '',
        display_name: moment.u_display_name ?? null,
        avatar_url: moment.u_avatar_url ?? null,
      };
      return formatMomentResponse(
        moment,
        authorRecord,
        baseUrl,
        adminAvatarUrl,
        settings?.gravatar_base_url,
        settings?.media_cdn_url
      );
    });

    const headers: Record<string, string> = {
      ...buildPaginationHeaders(
        page,
        perPage,
        total,
        `${baseUrl}/wp-json/wp/v2/moments`,
      ),
      'Cache-Control': !user && status === 'publish' && !search
        ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        : 'private, no-store',
    };

    return c.json(formattedMoments, 200, headers);
  } catch (error) {
    console.error('Error fetching moments:', error);
    return createWPError('fetch_error', 'Failed to fetch moments', 500);
  }
});

// GET /wp/v2/moments/comments/all - Admin list all moment comments
moments.get('/comments/all', authMiddleware, async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const isAdmin = ['administrator', 'editor'].includes(user.role);
    if (!isAdmin) {
      return createWPError('forbidden', 'You do not have permission to view moment comments', 403);
    }

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 50);
    const status = c.req.query('status') || 'all';
    const offset = (page - 1) * perPage;

    let query = `
      SELECT mc.*, SUBSTR(REPLACE(REPLACE(m.content, CHAR(10), ' '), CHAR(13), ' '), 1, 60) AS moment_preview
      FROM moment_comments mc
      LEFT JOIN moments m ON m.id = mc.moment_id
      WHERE 1 = 1
    `;
    const params: any[] = [];

    if (status !== 'all') {
      query += ' AND mc.status = ?';
      params.push(status);
    }

    query += ' ORDER BY mc.created_at DESC LIMIT ? OFFSET ?';
    params.push(perPage, offset);

    const result = await c.env.DB.prepare(query).bind(...params).all<any>();

    let countQuery = 'SELECT COUNT(*) AS total FROM moment_comments WHERE 1 = 1';
    const countParams: any[] = [];
    if (status !== 'all') {
      countQuery += ' AND status = ?';
      countParams.push(status);
    }

    const countResult = await c.env.DB.prepare(countQuery)
      .bind(...countParams)
      .first<{ total: number }>();

    const total = Number(countResult?.total || 0);
    const headers = buildPaginationHeaders(
      page,
      perPage,
      total,
      `${baseUrl}/wp-json/wp/v2/moments/comments/all`,
    );

    return c.json(
      (result.results || []).map((item) => formatMomentCommentResponse(item, baseUrl, true)),
      200,
      headers,
    );
  } catch (error) {
    console.error('Error fetching all moment comments:', error);
    return createWPError('fetch_error', 'Failed to fetch all moment comments', 500);
  }
});

// GET /wp/v2/moments/:id/comments - List moment comments
moments.get('/:id/comments', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const id = parseInt(c.req.param('id') || '');
    let isAdmin = false;

    try {
      const user = (c as any).get('user') as JWTPayload;
      isAdmin = !!user && ['administrator', 'editor'].includes(user.role);
    } catch {
      isAdmin = false;
    }

    const moment = await getMomentOr404(c.env, id);
    if (!moment) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const user = (c as any).get('user') as JWTPayload | undefined;
    if ((moment as any).status !== 'publish' && !canViewNonPublicContent(user, Number((moment as any).author_id))) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 50);
    const status = c.req.query('status') || (isAdmin ? 'all' : 'approved');
    const offset = (page - 1) * perPage;

    let query = `
      SELECT *
      FROM moment_comments
      WHERE moment_id = ?
    `;
    const params: any[] = [id];

    if (!isAdmin) {
      query += ` AND status = 'approved'`;
    } else if (status !== 'all') {
      query += ' AND status = ?';
      params.push(status);
    }

    query += ' ORDER BY created_at ASC LIMIT ? OFFSET ?';
    params.push(perPage, offset);

    const result = await c.env.DB.prepare(query).bind(...params).all<any>();

    let countQuery = `
      SELECT COUNT(*) AS total
      FROM moment_comments
      WHERE moment_id = ?
    `;
    const countParams: any[] = [id];

    if (!isAdmin) {
      countQuery += ` AND status = 'approved'`;
    } else if (status !== 'all') {
      countQuery += ' AND status = ?';
      countParams.push(status);
    }

    const countResult = await c.env.DB.prepare(countQuery)
      .bind(...countParams)
      .first<{ total: number }>();

    const total = Number(countResult?.total || 0);
    const headers = buildPaginationHeaders(
      page,
      perPage,
      total,
      `${baseUrl}/wp-json/wp/v2/moments/${id}/comments`,
    );

    return c.json(
      (result.results || []).map((item) => formatMomentCommentResponse(item, baseUrl, isAdmin)),
      200,
      headers,
    );
  } catch (error) {
    console.error('Error fetching moment comments:', error);
    return createWPError('fetch_error', 'Failed to fetch moment comments', 500);
  }
});

// POST /wp/v2/moments/:id/comments - Create moment comment
moments.post('/:id/comments', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const momentId = parseInt(c.req.param('id') || '');
    const moment = await getMomentOr404(c.env, momentId);

    if (!moment) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const user = c.get('user') as JWTPayload | undefined;
    if (moment.status !== 'publish' && !canViewNonPublicContent(user, Number(moment.author_id))) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const body = await c.req.json();
    let {
      parent,
      author_name,
      author_email,
      author_url,
      content,
      turnstile_token,
      website,
    } = body;

    const trimmedContent = String(content || '').trim();
    if (!trimmedContent) {
      return createWPError('rest_missing_callback_param', 'Missing parameter(s): content', 400);
    }
    if (trimmedContent.length > MAX_COMMENT_CONTENT_LENGTH) {
      return createWPError('rest_invalid_param', `Comment content cannot exceed ${MAX_COMMENT_CONTENT_LENGTH} characters.`, 400);
    }

    const rawAuthorUrl = String(author_url || '').trim();
    let safeAuthorUrl = '';
    if (rawAuthorUrl) {
      if (rawAuthorUrl.length > MAX_COMMENT_AUTHOR_URL_LENGTH) {
        return createWPError('rest_invalid_param', 'Invalid author_url.', 400);
      }
      safeAuthorUrl = sanitizeHttpUrl(rawAuthorUrl);
      if (!safeAuthorUrl) {
        return createWPError('rest_invalid_param', 'Invalid author_url. Only http and https URLs are allowed.', 400);
      }
    }

    let userId: number | null = null;
    let commentAuthorName = String(author_name || '').trim();
    let commentAuthorEmail = String(author_email || '').trim();
    let commentAuthorUrl = safeAuthorUrl;
    let parentCommentRecord: any = null;

    try {
      const user = (c as any).get('user') as JWTPayload;
      if (user) {
        userId = user.userId;
        const userRecord = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
          .bind(userId)
          .first<any>();

        if (userRecord) {
          commentAuthorName = userRecord.display_name || userRecord.username;
          commentAuthorEmail = userRecord.email;
          commentAuthorUrl = safeAuthorUrl;
        }
      }
    } catch {
      // guest comment
    }

    if (!userId && (!commentAuthorName || !commentAuthorEmail)) {
      return createWPError(
        'rest_missing_callback_param',
        'Missing parameter(s): author_name, author_email',
        400,
      );
    }

    if (!userId) {
      if (
        commentAuthorName.length > MAX_COMMENT_AUTHOR_NAME_LENGTH ||
        commentAuthorEmail.length > MAX_COMMENT_AUTHOR_EMAIL_LENGTH
      ) {
        return createWPError('rest_invalid_param', 'Author name or email is too long.', 400);
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(commentAuthorEmail)) {
        return createWPError('rest_invalid_param', 'Invalid author_email.', 400);
      }
    }

    if (parent) {
      parentCommentRecord = await c.env.DB.prepare(`
        SELECT id, author_name, author_email, content, status
        FROM moment_comments
        WHERE id = ?
          AND moment_id = ?
      `).bind(parent, momentId).first();

      const isAdminUser = !!user && ['administrator', 'editor'].includes(user.role);
      if (!parentCommentRecord || (!isAdminUser && parentCommentRecord.status !== 'approved')) {
        return createWPError('rest_comment_invalid_parent', 'Invalid parent comment ID.', 400);
      }
    }

    const moderation = await moderateCommentSubmission({
      authorEmail: commentAuthorEmail,
      authorIp: getClientIp(c),
      authorUrl: commentAuthorUrl,
      content: trimmedContent,
      env: c.env,
      honeypot: website,
      resourceColumn: 'moment_id',
      resourceId: momentId,
      settings,
      table: 'moment_comments',
      turnstileToken: turnstile_token,
      userId,
    });

    if (moderation.errorMessage) {
      return createWPError('rest_comment_rejected', moderation.errorMessage, moderation.errorStatus || 400);
    }

    const commentStatus = moderation.status || 'pending';
    const now = new Date().toISOString();

    const result = await c.env.DB.prepare(`
      INSERT INTO moment_comments (
        moment_id, parent_id, author_name, author_email, author_url,
        author_ip, content, status, user_id, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      momentId,
      parent || 0,
      commentAuthorName,
      commentAuthorEmail,
      commentAuthorUrl,
      getClientIp(c),
      trimmedContent,
      commentStatus,
      userId,
      now,
    ).run();

    if (commentStatus === 'approved') {
      await applyCountDelta(c.env, 'moments', momentId, 1);
    }

    const newComment = await c.env.DB.prepare(`
      SELECT *
      FROM moment_comments
      WHERE id = ?
    `).bind(result.meta.last_row_id).first<any>();

    const formattedComment = formatMomentCommentResponse(newComment, baseUrl, !!userId);

    runInBackground(
      c,
      sendCommentNotifications(c.env, {
        comment: newComment,
        idempotencyKeyPrefix: 'moment-comment',
        parentComment: parentCommentRecord,
        post: {
          id: momentId,
          slug: 'talking',
          title: getMomentNotificationTitle(moment)
        },
        commentLink: formattedComment.link
      })
    );

    if (commentStatus === 'approved' && !userId) {
      runInBackground(c, bumpPublicCacheVersion(c.env));
    }

    return c.json(formattedComment, 201);
  } catch (error) {
    console.error('Error creating moment comment:', error);
    return createWPError('create_error', 'Failed to create moment comment', 500);
  }
});

// PUT /wp/v2/moments/:id/comments/:commentId - Update moment comment
moments.put('/:id/comments/:commentId', authMiddleware, async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const isAdmin = ['administrator', 'editor'].includes(user.role);
    if (!isAdmin) {
      return createWPError('forbidden', 'You do not have permission to edit moment comments', 403);
    }

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const momentId = parseInt(c.req.param('id') || '');
    const commentId = parseInt(c.req.param('commentId') || '');
    const body = await c.req.json();
    const { status, content, author_name, author_email, author_url, author_ip } = body;

    const existingComment = await c.env.DB.prepare(`
      SELECT *
      FROM moment_comments
      WHERE id = ?
        AND moment_id = ?
    `).bind(commentId, momentId).first<any>();

    if (!existingComment) {
      return createWPError('rest_comment_invalid_id', 'Invalid moment comment ID.', 404);
    }

    const updates: string[] = [];
    const params: any[] = [];

    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }
    if (content !== undefined) {
      updates.push('content = ?');
      params.push(content);
    }
    if (author_name !== undefined) {
      updates.push('author_name = ?');
      params.push(author_name);
    }
    if (author_email !== undefined) {
      updates.push('author_email = ?');
      params.push(author_email);
    }
    if (author_url !== undefined) {
      const rawUrl = String(author_url || '').trim();
      const safeUrl = rawUrl ? sanitizeHttpUrl(rawUrl) : '';
      if (rawUrl && !safeUrl) {
        return createWPError('rest_invalid_param', 'Invalid author_url. Only http and https URLs are allowed.', 400);
      }
      updates.push('author_url = ?');
      params.push(safeUrl);
    }
    if (author_ip !== undefined) {
      updates.push('author_ip = ?');
      params.push(author_ip);
    }

    if (!updates.length) {
      return c.json(formatMomentCommentResponse(existingComment, baseUrl, true));
    }

    params.push(commentId, momentId);

    await c.env.DB.prepare(`
      UPDATE moment_comments
      SET ${updates.join(', ')}
      WHERE id = ?
        AND moment_id = ?
    `).bind(...params).run();

    const nextStatus = status !== undefined ? status : existingComment.status;
    const countDelta = getApprovedStatusDelta(existingComment.status, nextStatus);
    if (countDelta !== 0) {
      await applyCountDelta(c.env, 'moments', momentId, countDelta);
    }

    const updatedComment = await c.env.DB.prepare(`
      SELECT *
      FROM moment_comments
      WHERE id = ?
        AND moment_id = ?
    `).bind(commentId, momentId).first<any>();

    const formattedComment = formatMomentCommentResponse(updatedComment, baseUrl, true);

    if (existingComment.status !== 'approved' && nextStatus === 'approved') {
      const [parentCommentRecord, moment] = await Promise.all([
        updatedComment.parent_id
          ? c.env.DB.prepare(`
              SELECT id, author_name, author_email, content
              FROM moment_comments
              WHERE id = ?
                AND moment_id = ?
            `).bind(updatedComment.parent_id, momentId).first<any>()
          : Promise.resolve(null),
        getMomentOr404(c.env, momentId)
      ]);

      runInBackground(
        c,
        sendCommentNotifications(c.env, {
          comment: updatedComment,
          idempotencyKeyPrefix: 'moment-comment',
          parentComment: parentCommentRecord,
          notifyAdmin: false,
          post: {
            id: momentId,
            slug: 'talking',
            title: getMomentNotificationTitle(moment)
          },
          commentLink: formattedComment.link
        })
      );
    }

    return c.json(formattedComment);
  } catch (error) {
    console.error('Error updating moment comment:', error);
    return createWPError('update_error', 'Failed to update moment comment', 500);
  }
});

// DELETE /wp/v2/moments/:id/comments/:commentId - Delete moment comment
moments.delete('/:id/comments/:commentId', authMiddleware, async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const isAdmin = ['administrator', 'editor'].includes(user.role);
    if (!isAdmin) {
      return createWPError('forbidden', 'You do not have permission to delete moment comments', 403);
    }

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const momentId = parseInt(c.req.param('id') || '');
    const commentId = parseInt(c.req.param('commentId') || '');
    const force = c.req.query('force') === 'true';

    const existingComment = await c.env.DB.prepare(`
      SELECT *
      FROM moment_comments
      WHERE id = ?
        AND moment_id = ?
    `).bind(commentId, momentId).first<any>();

    if (!existingComment) {
      return createWPError('rest_comment_invalid_id', 'Invalid moment comment ID.', 404);
    }

    if (force) {
      await c.env.DB.prepare(`
        DELETE FROM moment_comments
        WHERE id = ?
          AND moment_id = ?
      `).bind(commentId, momentId).run();
    } else {
      await c.env.DB.prepare(`
        UPDATE moment_comments
        SET status = 'trash'
        WHERE id = ?
          AND moment_id = ?
      `).bind(commentId, momentId).run();
    }

    await applyCountDelta(c.env, 'moments', momentId, existingComment.status === 'approved' ? -1 : 0);

    return c.json({
      deleted: !!force,
      previous: formatMomentCommentResponse(existingComment, baseUrl, true),
    });
  } catch (error) {
    console.error('Error deleting moment comment:', error);
    return createWPError('delete_error', 'Failed to delete moment comment', 500);
  }
});

// POST /wp/v2/moments/:id/like - Like moment
moments.post('/:id/like', async (c) => {
  try {
    const id = parseInt(c.req.param('id') || '', 10);
    if (!isValidPositiveId(id)) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }
    const clientIp = getClientIp(c);
    if (isLikeThrottled(clientIp, id, 'like')) {
      return createWPError('too_many_requests', 'Too many requests. Please try again later.', 429);
    }

    const moment = await getMomentOr404(c.env, id);
    if (!moment || moment.status !== 'publish') {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    await c.env.DB.prepare(`
      UPDATE moments
      SET like_count = like_count + 1
      WHERE id = ?
    `).bind(id).run();

    const updated = await c.env.DB.prepare('SELECT like_count FROM moments WHERE id = ?')
      .bind(id)
      .first<{ like_count: number }>();

    // Do not invalidate the entire site's cache on every anonymous like click.
    return c.json({
      id,
      like_count: Number(updated?.like_count || 0),
      liked: true,
    });
  } catch (error) {
    console.error('Error liking moment:', error);
    return createWPError('like_error', 'Failed to like moment', 500);
  }
});

// DELETE /wp/v2/moments/:id/like - Unlike moment
moments.delete('/:id/like', async (c) => {
  try {
    const id = parseInt(c.req.param('id') || '', 10);
    if (!isValidPositiveId(id)) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }
    const clientIp = getClientIp(c);
    if (isLikeThrottled(clientIp, id, 'unlike')) {
      return createWPError('too_many_requests', 'Too many requests. Please try again later.', 429);
    }

    const moment = await getMomentOr404(c.env, id);
    if (!moment || moment.status !== 'publish') {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    await c.env.DB.prepare(`
      UPDATE moments
      SET like_count = CASE WHEN like_count > 0 THEN like_count - 1 ELSE 0 END
      WHERE id = ?
    `).bind(id).run();

    const updated = await c.env.DB.prepare('SELECT like_count FROM moments WHERE id = ?')
      .bind(id)
      .first<{ like_count: number }>();

    // Do not invalidate the entire site's cache on every anonymous unlike click.
    return c.json({
      id,
      like_count: Number(updated?.like_count || 0),
      liked: false,
    });
  } catch (error) {
    console.error('Error unliking moment:', error);
    return createWPError('unlike_error', 'Failed to unlike moment', 500);
  }
});

// GET /wp/v2/moments/:id - Get single moment
moments.get('/:id', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const adminAvatarUrl = await getAdminAvatarUrl(
      settings?.admin_email,
      settings?.gravatar_base_url
    );
    const id = parseInt(c.req.param('id') || '');

    const moment = await getMomentOr404(c.env, id);
    if (!moment) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const user = (c as any).get('user') as JWTPayload | undefined;
    if ((moment as any).status !== 'publish' && !canViewNonPublicContent(user, Number((moment as any).author_id))) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    const author = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind((moment as any).author_id)
      .first();

    if (!user && !isBotUserAgent(c.req.header('user-agent'))) {
      runInBackground(
        c,
        c.env.DB.prepare('UPDATE moments SET view_count = view_count + 1 WHERE id = ?')
          .bind(id)
          .run()
      );
    }

    return c.json(
      formatMomentResponse(moment, author, baseUrl, adminAvatarUrl, settings?.gravatar_base_url, settings?.media_cdn_url),
      200,
      {
        'Cache-Control': !user && (moment as any).status === 'publish'
          ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
          : 'private, no-store',
      }
    );
  } catch (error) {
    console.error('Error fetching moment:', error);
    return createWPError('fetch_error', 'Failed to fetch moment', 500);
  }
});

// POST /wp/v2/moments - Create moment
moments.post('/', authMiddleware, requireRole('administrator', 'editor', 'author'), async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const body = await c.req.json();

    const { content, status = 'publish', media_urls = [] } = body;

    if (!content || content.trim() === '') {
      return createWPError('missing_content', 'Content is required', 400);
    }

    if (!['publish', 'draft', 'trash'].includes(status)) {
      return createWPError('invalid_status', 'Invalid status', 400);
    }

    const mediaUrlsJson = JSON.stringify(media_urls);
    const result = await c.env.DB.prepare(`
      INSERT INTO moments (content, author_id, status, media_urls)
      VALUES (?, ?, ?, ?)
    `).bind(content, user.userId, status, mediaUrlsJson).run();

    const momentId = result.meta.last_row_id;
    const moment = await c.env.DB.prepare('SELECT * FROM moments WHERE id = ?')
      .bind(momentId)
      .first();

    const author = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind(user.userId)
      .first();

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const adminAvatarUrl = await getAdminAvatarUrl(
      settings?.admin_email,
      settings?.gravatar_base_url
    );

    return c.json(
      formatMomentResponse(moment, author, baseUrl, adminAvatarUrl, settings?.gravatar_base_url, settings?.media_cdn_url),
      201
    );
  } catch (error) {
    console.error('Error creating moment:', error);
    return createWPError('create_error', 'Failed to create moment', 500);
  }
});

// PUT /wp/v2/moments/:id - Update moment
moments.put('/:id', authMiddleware, async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const id = parseInt(c.req.param('id') || '');
    const body = await c.req.json();

    const existingMoment = await c.env.DB.prepare('SELECT * FROM moments WHERE id = ?')
      .bind(id)
      .first() as any;

    if (!existingMoment) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    if (existingMoment.author_id !== user.userId && user.role !== 'administrator') {
      return createWPError('forbidden', 'You do not have permission to edit this moment', 403);
    }

    const { content, status, media_urls } = body;
    const updates: string[] = [];
    const params: any[] = [];

    if (content !== undefined) {
      updates.push('content = ?');
      params.push(content);
    }

    if (status !== undefined) {
      if (!['publish', 'draft', 'trash'].includes(status)) {
        return createWPError('invalid_status', 'Invalid status', 400);
      }
      updates.push('status = ?');
      params.push(status);
    }

    if (media_urls !== undefined) {
      updates.push('media_urls = ?');
      params.push(JSON.stringify(media_urls));
    }

    updates.push('updated_at = CURRENT_TIMESTAMP');

    if (updates.length === 1) {
      return createWPError('no_changes', 'No changes to update', 400);
    }

    params.push(id);

    await c.env.DB.prepare(`
      UPDATE moments SET ${updates.join(', ')} WHERE id = ?
    `).bind(...params).run();

    const moment = await c.env.DB.prepare('SELECT * FROM moments WHERE id = ?')
      .bind(id)
      .first();

    const author = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind((moment as any).author_id)
      .first();

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const adminAvatarUrl = await getAdminAvatarUrl(
      settings?.admin_email,
      settings?.gravatar_base_url
    );

    return c.json(
      formatMomentResponse(moment, author, baseUrl, adminAvatarUrl, settings?.gravatar_base_url, settings?.media_cdn_url)
    );
  } catch (error) {
    console.error('Error updating moment:', error);
    return createWPError('update_error', 'Failed to update moment', 500);
  }
});

// DELETE /wp/v2/moments/:id - Delete moment
moments.delete('/:id', authMiddleware, async (c) => {
  try {
    const user = (c as any).get('user') as JWTPayload;
    const id = parseInt(c.req.param('id') || '');
    const force = c.req.query('force') === 'true';

    const existingMoment = await c.env.DB.prepare('SELECT * FROM moments WHERE id = ?')
      .bind(id)
      .first() as any;

    if (!existingMoment) {
      return createWPError('moment_not_found', 'Moment not found', 404);
    }

    if (existingMoment.author_id !== user.userId && user.role !== 'administrator') {
      return createWPError('forbidden', 'You do not have permission to delete this moment', 403);
    }

    if (force) {
      await c.env.DB.prepare('DELETE FROM moments WHERE id = ?').bind(id).run();
      return c.json({ deleted: true, previous: existingMoment });
    }

    await c.env.DB.prepare(`
      UPDATE moments
      SET status = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind('trash', id).run();

    const moment = await c.env.DB.prepare('SELECT * FROM moments WHERE id = ?')
      .bind(id)
      .first();

    const author = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind((moment as any).author_id)
      .first();

    const settings = await getSiteSettings(c.env);
    const baseUrl = getBaseUrl(settings?.site_url);
    const adminAvatarUrl = await getAdminAvatarUrl(
      settings?.admin_email,
      settings?.gravatar_base_url
    );

    return c.json(
      formatMomentResponse(moment, author, baseUrl, adminAvatarUrl, settings?.gravatar_base_url, settings?.media_cdn_url)
    );
  } catch (error) {
    console.error('Error deleting moment:', error);
    return createWPError('delete_error', 'Failed to delete moment', 500);
  }
});

export default moments;
