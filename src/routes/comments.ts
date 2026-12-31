import { Hono } from 'hono';
import type { AppEnv, Comment, JWTPayload, User } from '../types';
import { authMiddleware, optionalAuthMiddleware } from '../auth';
import {
  getSiteSettings,
  formatCommentResponse,
  buildPaginationHeaders,
  canViewNonPublicContent,
  createWPError,
  isValidPositiveId,
  parsePageParam,
  parsePerPageParam,
  parseSqlOrder,
  sanitizeHttpUrl,
  sendWebhook
} from '../utils';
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

const comments = new Hono<AppEnv>();

interface CommentWithPost extends Comment {
  post_slug: string;
  post_title: string | null;
  post_status: string;
  post_author_id: number;
}

interface ParentCommentRecord {
  id: number;
  post_id: number;
  author_name: string;
  author_email: string;
  content: string;
  status: string;
}

interface PostRecord {
  id: number;
  slug: string;
  title: string;
  comment_status: string;
  status: string;
  author_id: number;
}

// GET /wp/v2/comments - List comments
comments.get('/', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user') as JWTPayload | undefined;
    const isAdmin = !!user && ['administrator', 'editor'].includes(user.role);

    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 10);
    const postId = c.req.query('post');
    const parent = c.req.query('parent');
    const author = c.req.query('author');
    const authorEmail = c.req.query('author_email');
    const status = c.req.query('status') || (isAdmin ? 'all' : 'approved');
    const orderby = c.req.query('orderby') || 'date_gmt';
    const order = parseSqlOrder(c.req.query('order'), 'DESC');
    const offset = (page - 1) * perPage;

    // Build query
    let query = `
      SELECT c.*, p.slug as post_slug, p.title as post_title
      FROM comments c
      INNER JOIN posts p ON c.post_id = p.id
      WHERE 1=1
    `;
    const params: any[] = [];

    // Only show approved comments to non-admins
    if (!isAdmin) {
      query += ` AND c.status = 'approved'`;
      if (user) {
        query += ` AND (p.status = 'publish' OR p.author_id = ?)`;
        params.push(user.userId);
      } else {
        query += ` AND p.status = 'publish'`;
      }
    } else if (status !== 'all') {
      query += ` AND c.status = ?`;
      params.push(status);
    }

    if (postId) {
      query += ` AND c.post_id = ?`;
      params.push(parseInt(postId));
    }

    if (parent !== undefined) {
      query += ` AND c.parent_id = ?`;
      params.push(parseInt(parent));
    }

    if (author) {
      query += ` AND c.user_id = ?`;
      params.push(parseInt(author));
    }

    if (authorEmail && isAdmin) {
      query += ` AND c.author_email = ?`;
      params.push(authorEmail);
    }

    // Order
    const orderMap: Record<string, string> = {
      date: 'c.created_at',
      date_gmt: 'c.created_at',
      id: 'c.id',
      author_name: 'c.author_name',
      post: 'c.post_id'
    };
    const orderColumn = orderMap[orderby] || 'c.created_at';
    query += ` ORDER BY ${orderColumn} ${order} LIMIT ? OFFSET ?`;
    params.push(perPage, offset);

    const result = await c.env.DB.prepare(query).bind(...params).all<CommentWithPost>();

    // Get total count
    let countQuery = `SELECT COUNT(*) as count FROM comments c INNER JOIN posts p ON c.post_id = p.id WHERE 1=1`;
    const countParams: any[] = [];

    if (!isAdmin) {
      countQuery += ` AND c.status = 'approved'`;
      if (user) {
        countQuery += ` AND (p.status = 'publish' OR p.author_id = ?)`;
        countParams.push(user.userId);
      } else {
        countQuery += ` AND p.status = 'publish'`;
      }
    } else if (status !== 'all') {
      countQuery += ` AND c.status = ?`;
      countParams.push(status);
    }

    if (postId) {
      countQuery += ` AND c.post_id = ?`;
      countParams.push(parseInt(postId));
    }

    if (parent !== undefined) {
      countQuery += ` AND c.parent_id = ?`;
      countParams.push(parseInt(parent));
    }

    if (author) {
      countQuery += ` AND c.user_id = ?`;
      countParams.push(parseInt(author));
    }

    if (authorEmail && isAdmin) {
      countQuery += ` AND c.author_email = ?`;
      countParams.push(authorEmail);
    }

    const countResult = await c.env.DB.prepare(countQuery).bind(...countParams).first<{ count: number }>();
    const totalItems = countResult?.count || 0;

    // Format comments
    const formattedComments = await Promise.all(
      result.results.map(async (comment) => {
        return formatCommentResponse(
          comment,
          baseUrl,
          comment.post_slug,
          isAdmin,
          comment.post_title ?? undefined,
          settings.gravatar_base_url
        );
      })
    );

    // Add pagination headers
    const headers: Record<string, string> = {
      ...buildPaginationHeaders(
        page,
        perPage,
        totalItems,
        `${baseUrl}/wp-json/wp/v2/comments`
      ),
      'Cache-Control': !user
        ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        : 'private, no-store',
    };

    return c.json(formattedComments, 200, headers);
  } catch (error: any) {
    console.error('Error listing comments:', error);
    return createWPError('rest_internal_error', 'Internal server error.', 500);
  }
});

// GET /wp/v2/comments/:id - Get single comment
comments.get('/:id', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user') as JWTPayload | undefined;
    const isAdmin = !!user && ['administrator', 'editor'].includes(user.role);

    const id = parseInt(c.req.param('id') || '', 10);
    if (!isValidPositiveId(id)) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    const comment = await c.env.DB.prepare(`
      SELECT c.*, p.slug as post_slug, p.title as post_title,
             p.status as post_status, p.author_id as post_author_id
      FROM comments c
      INNER JOIN posts p ON c.post_id = p.id
      WHERE c.id = ?
    `).bind(id).first<CommentWithPost>();

    if (!comment) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    if (comment.post_status !== 'publish' && !canViewNonPublicContent(user, comment.post_author_id)) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    // Only show non-approved comments to admins
    if (!isAdmin && comment.status !== 'approved') {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    const formattedComment = await formatCommentResponse(
      comment,
      baseUrl,
      comment.post_slug,
      isAdmin,
      comment.post_title ?? undefined,
      settings.gravatar_base_url
    );

    return c.json(formattedComment);
  } catch (error: any) {
    return createWPError('rest_internal_error', error.message, 500);
  }
});

// POST /wp/v2/comments - Create comment
comments.post('/', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const body = await c.req.json();
    let {
      post,
      parent,
      author,
      author_name,
      author_email,
      author_url,
      content,
      turnstile_token,
      website,
    } = body;
    let postId = Number(post || 0);
    const parentId = Number(parent || 0);
    let parentCommentRecord: ParentCommentRecord | null = null;

    // If post is not provided but parent is, get post_id from parent comment
    if (!postId && parentId) {
      parentCommentRecord = await c.env.DB.prepare(
        'SELECT id, post_id, author_name, author_email, content, status FROM comments WHERE id = ?'
      )
        .bind(parentId)
        .first<ParentCommentRecord>();

      if (parentCommentRecord) {
        postId = Number(parentCommentRecord.post_id);
      }
    }

    // Validate required fields
    if (!postId) {
      return createWPError('rest_missing_callback_param', 'Missing parameter(s): post', 400);
    }

    const trimmedContent = String(content || '').trim();
    if (!trimmedContent) {
      return createWPError('rest_missing_callback_param', 'Missing parameter(s): content', 400);
    }
    if (trimmedContent.length > MAX_COMMENT_CONTENT_LENGTH) {
      return createWPError('rest_invalid_param', `Comment content cannot exceed ${MAX_COMMENT_CONTENT_LENGTH} characters.`, 400);
    }

    // Validate author_url protocol (prevent javascript: XSS)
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

    // Check if authenticated
    let userId: number | null = null;
    let commentAuthorName = String(author_name || '').trim();
    let commentAuthorEmail = String(author_email || '').trim();
    let commentAuthorUrl = safeAuthorUrl;

    try {
      const user = c.get('user') as JWTPayload | undefined;
      if (user) {
        userId = user.userId;
        // Get user details from database
        const userRecord = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
          .bind(userId)
          .first<User>();
        if (userRecord) {
          commentAuthorName = userRecord.display_name || userRecord.username;
          commentAuthorEmail = userRecord.email;
        }
      }
    } catch (e) {
      // Not authenticated
    }

    // If not authenticated, require author_name and author_email
    if (!userId) {
      if (!commentAuthorName || !commentAuthorEmail) {
        return createWPError(
          'rest_missing_callback_param',
          'Missing parameter(s): author_name, author_email',
          400
        );
      }

      if (
        commentAuthorName.length > MAX_COMMENT_AUTHOR_NAME_LENGTH ||
        commentAuthorEmail.length > MAX_COMMENT_AUTHOR_EMAIL_LENGTH
      ) {
        return createWPError('rest_invalid_param', 'Author name or email is too long.', 400);
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(commentAuthorEmail)) {
        return createWPError('rest_invalid_param', 'Invalid author_email.', 400);
      }
    }

    // Verify post exists and comments are open
    const postRecord = await c.env.DB.prepare(
      'SELECT id, slug, title, comment_status, status, author_id FROM posts WHERE id = ? AND post_type = ?'
    )
      .bind(postId, 'post')
      .first<PostRecord>();

    if (!postRecord) {
      return createWPError('rest_comment_invalid_post_id', 'Invalid post ID.', 404);
    }

    const user = c.get('user') as JWTPayload | undefined;
    if (postRecord.status !== 'publish' && !canViewNonPublicContent(user, postRecord.author_id)) {
      return createWPError('rest_comment_invalid_post_id', 'Invalid post ID.', 404);
    }

    if (postRecord.comment_status === 'closed') {
      return createWPError('rest_comment_closed', 'Comments are closed for this post.', 403);
    }

    // Verify parent comment exists if provided
    if (parentId) {
      if (!parentCommentRecord) {
        parentCommentRecord = await c.env.DB.prepare(
          'SELECT id, post_id, author_name, author_email, content, status FROM comments WHERE id = ?'
        )
          .bind(parentId)
          .first<ParentCommentRecord>();
      }

      const isAdminUser = !!user && ['administrator', 'editor'].includes(user.role);
      if (
        !parentCommentRecord ||
        Number(parentCommentRecord.post_id) !== postId ||
        (!isAdminUser && parentCommentRecord.status !== 'approved')
      ) {
        return createWPError('rest_comment_invalid_parent', 'Invalid parent comment ID.', 400);
      }
    }

    // Get IP from request
    const authorIp = getRequestIp(c);

    const now = new Date().toISOString();

    const moderation = await moderateCommentSubmission({
      authorEmail: commentAuthorEmail,
      authorIp,
      authorUrl: commentAuthorUrl,
      content: trimmedContent,
      env: c.env,
      honeypot: website,
      resourceColumn: 'post_id',
      resourceId: postId,
      settings,
      table: 'comments',
      turnstileToken: turnstile_token,
      userId,
    });

    if (moderation.errorMessage) {
      return createWPError('rest_comment_rejected', moderation.errorMessage, moderation.errorStatus || 400);
    }

    const commentStatus = moderation.status || 'pending';

    // Insert comment
    const result = await c.env.DB.prepare(`
      INSERT INTO comments (
        post_id, parent_id, author_name, author_email, author_url,
        author_ip, content, status, user_id, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      postId,
      parentId,
      commentAuthorName,
      commentAuthorEmail,
      commentAuthorUrl,
      authorIp,
      trimmedContent,
      commentStatus,
      userId,
      now
    ).run();

    const commentId = result.meta.last_row_id;

    // Update comment count
    if (commentStatus === 'approved') {
      await applyCountDelta(c.env, 'posts', postId, 1);
    }

    // Get the created comment
    const newComment = await c.env.DB.prepare(`
      SELECT c.*, p.slug as post_slug, p.title as post_title
      FROM comments c
      LEFT JOIN posts p ON c.post_id = p.id
      WHERE c.id = ?
    `).bind(commentId).first<CommentWithPost>();

    if (!newComment) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    const formattedComment = await formatCommentResponse(
      newComment,
      baseUrl,
      newComment.post_slug,
      false,
      newComment.post_title ?? undefined,
      settings.gravatar_base_url
    );

    // Do not fire external webhooks for spam comments
    if (commentStatus !== 'spam') {
      runInBackground(c, sendWebhook(c.env, 'comment.created', formattedComment));
    }

    if (commentStatus === 'approved' && !userId) {
      runInBackground(c, bumpPublicCacheVersion(c.env));
    }

    runInBackground(
      c,
      sendCommentNotifications(c.env, {
        comment: newComment,
        parentComment: parentCommentRecord,
        post: {
          id: postId,
          slug: newComment.post_slug,
          title: newComment.post_title || postRecord.title
        },
        commentLink: formattedComment.link
      })
    );

    return c.json(formattedComment, 201);
  } catch (error: any) {
    console.error('Error creating comment:', error);
    return createWPError('rest_internal_error', 'Internal server error.', 500);
  }
});

// PUT /wp/v2/comments/:id - Update comment
comments.put('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user');
    const isAdmin = ['administrator', 'editor'].includes(user.role);

    const id = parseInt(c.req.param('id') || '');
    const body = await c.req.json();
    const { status, content, author_name, author_email, author_url, author_ip } = body;

    // Check if comment exists
    const existingComment = await c.env.DB.prepare('SELECT * FROM comments WHERE id = ?')
      .bind(id)
      .first<Comment>();

    if (!existingComment) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    // Only admins can update comments
    if (!isAdmin) {
      return createWPError(
        'rest_cannot_edit',
        'Sorry, you are not allowed to edit this comment.',
        403
      );
    }

    // Build update query dynamically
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

    if (updates.length === 0) {
      // No updates, return existing comment
      // Get comment with post info
      const commentWithPost = await c.env.DB.prepare(`
        SELECT c.*, p.slug as post_slug, p.title as post_title
        FROM comments c
        LEFT JOIN posts p ON c.post_id = p.id
        WHERE c.id = ?
      `).bind(id).first<CommentWithPost>();

      if (!commentWithPost) {
        return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
      }

      const formattedComment = await formatCommentResponse(
        commentWithPost,
        baseUrl,
        commentWithPost.post_slug,
        isAdmin,
        commentWithPost.post_title ?? undefined,
        settings.gravatar_base_url
      );
      return c.json(formattedComment);
    }

    const updateQuery = `UPDATE comments SET ${updates.join(', ')} WHERE id = ?`;
    params.push(id);

    await c.env.DB.prepare(updateQuery).bind(...params).run();

    const nextStatus = status !== undefined ? status : existingComment.status;
    const countDelta = getApprovedStatusDelta(existingComment.status, nextStatus);
    if (countDelta !== 0) {
      await applyCountDelta(c.env, 'posts', existingComment.post_id, countDelta);
    }

    // Get updated comment
    const updatedComment = await c.env.DB.prepare(`
      SELECT c.*, p.slug as post_slug, p.title as post_title
      FROM comments c
      LEFT JOIN posts p ON c.post_id = p.id
      WHERE c.id = ?
    `).bind(id).first<CommentWithPost>();

    if (!updatedComment) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    const formattedComment = await formatCommentResponse(
      updatedComment,
      baseUrl,
      updatedComment.post_slug,
      isAdmin,
      updatedComment.post_title ?? undefined,
      settings.gravatar_base_url
    );

    // Trigger webhook asynchronously
    runInBackground(c, sendWebhook(c.env, 'comment.updated', formattedComment));

    if (existingComment.status !== 'approved' && nextStatus === 'approved') {
      const parentCommentRecord = updatedComment.parent_id
        ? await c.env.DB.prepare(
            'SELECT id, post_id, author_name, author_email, content FROM comments WHERE id = ?'
          )
            .bind(updatedComment.parent_id)
            .first<ParentCommentRecord>()
        : null;

      runInBackground(
        c,
        sendCommentNotifications(c.env, {
          comment: updatedComment,
          parentComment: parentCommentRecord,
          notifyAdmin: false,
          post: {
            id: updatedComment.post_id,
            slug: updatedComment.post_slug,
            title: updatedComment.post_title
          },
          commentLink: formattedComment.link
        })
      );
    }

    return c.json(formattedComment);
  } catch (error: any) {
    return createWPError('rest_internal_error', error.message, 500);
  }
});

// DELETE /wp/v2/comments/:id - Delete comment
comments.delete('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user');
    const isAdmin = ['administrator', 'editor'].includes(user.role);

    const id = parseInt(c.req.param('id') || '');
    const force = c.req.query('force') === 'true';

    // Check if comment exists
    const comment = await c.env.DB.prepare(`
      SELECT c.*, p.slug as post_slug, p.title as post_title
      FROM comments c
      LEFT JOIN posts p ON c.post_id = p.id
      WHERE c.id = ?
    `).bind(id).first<CommentWithPost>();

    if (!comment) {
      return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
    }

    // Only admins can delete comments
    if (!isAdmin) {
      return createWPError(
        'rest_cannot_delete',
        'Sorry, you are not allowed to delete this comment.',
        403
      );
    }

    if (force) {
      // Permanently delete
      await c.env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(id).run();

      await applyCountDelta(c.env, 'posts', comment.post_id, comment.status === 'approved' ? -1 : 0);

      const formattedComment = await formatCommentResponse(
        comment,
        baseUrl,
        comment.post_slug,
        isAdmin,
        comment.post_title ?? undefined,
        settings.gravatar_base_url
      );

      // Trigger webhook for comment deletion asynchronously
      runInBackground(c, sendWebhook(c.env, 'comment.deleted', formattedComment));

      return c.json({ deleted: true, previous: formattedComment });
    } else {
      // Move to trash
      await c.env.DB.prepare('UPDATE comments SET status = ? WHERE id = ?')
        .bind('trash', id)
        .run();

      await applyCountDelta(c.env, 'posts', comment.post_id, comment.status === 'approved' ? -1 : 0);

      const trashedComment = await c.env.DB.prepare(`
        SELECT c.*, p.slug as post_slug, p.title as post_title
        FROM comments c
        LEFT JOIN posts p ON c.post_id = p.id
        WHERE c.id = ?
      `).bind(id).first<CommentWithPost>();

      if (!trashedComment) {
        return createWPError('rest_comment_invalid_id', 'Invalid comment ID.', 404);
      }

      const formattedComment = await formatCommentResponse(
        trashedComment,
        baseUrl,
        trashedComment.post_slug,
        isAdmin,
        trashedComment.post_title ?? undefined,
        settings.gravatar_base_url
      );

      // Trigger webhook for comment update asynchronously
      runInBackground(c, sendWebhook(c.env, 'comment.updated', formattedComment));

      return c.json(formattedComment);
    }
  } catch (error: any) {
    return createWPError('rest_internal_error', error.message, 500);
  }
});

export default comments;
