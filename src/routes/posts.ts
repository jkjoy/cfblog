import { Hono } from 'hono';
import type { AppEnv, JWTPayload, Post } from '../types';
import {
  canViewNonPublicContent,
  formatPostResponse,
  generateSlug,
  generateSlugWithAI,
  generateExcerptWithAI,
  buildPaginationHeaders,
  createWPError,
  getSiteSettings,
  isBotUserAgent,
  isEditorRole,
  isValidPositiveId,
  parsePageParam,
  parsePerPageParam,
  parseSqlOrder,
  sendWebhook
} from '../utils';
import { authMiddleware, optionalAuthMiddleware, requireRole, canEditPost, canDeletePost, canPublishPost } from '../auth';
import { runInBackground } from '../public-site/cache';

const posts = new Hono<AppEnv>();
const POST_STATUSES = new Set(['publish', 'draft', 'pending', 'private', 'trash']);

// GET /wp/v2/posts - List posts
posts.get('/', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';
    const user = c.get('user') as JWTPayload | undefined;

    const page = parsePageParam(c.req.query('page'));
    const perPage = parsePerPageParam(c.req.query('per_page'), 10);
    const status = (c.req.query('status') || 'publish').trim().toLowerCase();
    const author = c.req.query('author');
    const categories = c.req.query('categories');
    const tags = c.req.query('tags');
    const search = c.req.query('search');
    const slug = c.req.query('slug');  // 添加 slug 参数
    const sticky = c.req.query('sticky');  // 添加 sticky 参数
    const orderby = c.req.query('orderby') || 'date';
    const order = parseSqlOrder(c.req.query('order'), 'DESC');

    const offset = (page - 1) * perPage;
    const allowedStatuses = new Set(['publish', 'draft', 'pending', 'private', 'trash']);
    const includeAllStatuses = status === 'all';

    if (!includeAllStatuses && !allowedStatuses.has(status)) {
      return createWPError('rest_invalid_param', 'Invalid post status.', 400);
    }

    if ((includeAllStatuses || status !== 'publish') && !user) {
      return createWPError('rest_not_logged_in', 'You are not currently logged in.', 401);
    }

    const filters: string[] = ['post_type = ?'];
    const filterParams: any[] = ['post'];

    if (!includeAllStatuses) {
      filters.push('status = ?');
      filterParams.push(status);
    }

    if (user && (includeAllStatuses || status !== 'publish') && !isEditorRole(user)) {
      filters.push('author_id = ?');
      filterParams.push(user.userId);
    }

    if (author) {
      filters.push('author_id = ?');
      filterParams.push(parseInt(author));
    }

    // Filter by slug
    if (slug) {
      filters.push('slug = ?');
      filterParams.push(slug);
    }

    // Filter by sticky
    if (sticky !== undefined) {
      const stickyValue = sticky === 'true' || sticky === '1' ? 1 : 0;
      filters.push('sticky = ?');
      filterParams.push(stickyValue);
    }

    // Filter by categories (支持ID或slug) - resolve once for both list and count queries
    if (categories) {
      const categoryValues = categories.split(',').map((val: string) => val.trim()).filter(Boolean);
      const isNumeric = categoryValues.every((val: string) => !isNaN(parseInt(val)));
      let categoryIds: number[] = [];

      if (isNumeric) {
        categoryIds = categoryValues.map((id: string) => parseInt(id));
      } else if (categoryValues.length > 0) {
        const slugPlaceholders = categoryValues.map(() => '?').join(',');
        const categoryResult = await c.env.DB.prepare(
          `SELECT id FROM categories WHERE slug IN (${slugPlaceholders})`
        ).bind(...categoryValues).all<{ id: number }>();
        categoryIds = categoryResult.results.map((cat) => cat.id);
      }

      if (categoryIds.length > 0) {
        filters.push(`id IN (SELECT post_id FROM post_categories WHERE category_id IN (${categoryIds.map(() => '?').join(',')}))`);
        filterParams.push(...categoryIds);
      } else {
        filters.push('1 = 0');
      }
    }

    // Filter by tags (支持ID或slug) - resolve once for both list and count queries
    if (tags) {
      const tagValues = tags.split(',').map((val: string) => val.trim()).filter(Boolean);
      const isNumeric = tagValues.every((val: string) => !isNaN(parseInt(val)));
      let tagIds: number[] = [];

      if (isNumeric) {
        tagIds = tagValues.map((id: string) => parseInt(id));
      } else if (tagValues.length > 0) {
        const slugPlaceholders = tagValues.map(() => '?').join(',');
        const tagResult = await c.env.DB.prepare(
          `SELECT id FROM tags WHERE slug IN (${slugPlaceholders})`
        ).bind(...tagValues).all<{ id: number }>();
        tagIds = tagResult.results.map((tag) => tag.id);
      }

      if (tagIds.length > 0) {
        filters.push(`id IN (SELECT post_id FROM post_tags WHERE tag_id IN (${tagIds.map(() => '?').join(',')}))`);
        filterParams.push(...tagIds);
      } else {
        filters.push('1 = 0');
      }
    }

    if (search) {
      filters.push('(title LIKE ? OR content LIKE ? OR excerpt LIKE ? OR slug LIKE ?)');
      filterParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereClause = filters.join(' AND ');

    // Order
    const orderMap: Record<string, string> = {
      date: 'COALESCE(published_at, created_at)',
      modified: 'updated_at',
      title: 'title',
      id: 'id'
    };
    const orderColumn = orderMap[orderby] || 'COALESCE(published_at, created_at)';
    const query = `SELECT * FROM posts WHERE ${whereClause} ORDER BY ${orderColumn} ${order} LIMIT ? OFFSET ?`;
    const countQuery = `SELECT COUNT(*) as count FROM posts WHERE ${whereClause}`;

    const [result, countResult] = await Promise.all([
      c.env.DB.prepare(query).bind(...filterParams, perPage, offset).all<Post>(),
      c.env.DB.prepare(countQuery).bind(...filterParams).first<{ count: number }>()
    ]);
    const totalItems = countResult?.count || 0;

    // Batch-fetch categories and tags for all posts on this page (eliminates N+1 queries)
    const postIds = result.results.map((post) => post.id);
    const categoriesByPost = new Map<number, number[]>();
    const tagsByPost = new Map<number, number[]>();

    if (postIds.length > 0) {
      const placeholders = postIds.map(() => '?').join(',');
      const [categoryRows, tagRows] = await Promise.all([
        c.env.DB.prepare(
          `SELECT post_id, category_id FROM post_categories WHERE post_id IN (${placeholders})`
        ).bind(...postIds).all<{ post_id: number; category_id: number }>(),
        c.env.DB.prepare(
          `SELECT post_id, tag_id FROM post_tags WHERE post_id IN (${placeholders})`
        ).bind(...postIds).all<{ post_id: number; tag_id: number }>()
      ]);

      for (const row of categoryRows.results || []) {
        const list = categoriesByPost.get(row.post_id) || [];
        list.push(row.category_id);
        categoriesByPost.set(row.post_id, list);
      }

      for (const row of tagRows.results || []) {
        const list = tagsByPost.get(row.post_id) || [];
        list.push(row.tag_id);
        tagsByPost.set(row.post_id, list);
      }
    }

    const formattedPosts = result.results.map((post) =>
      formatPostResponse(
        post,
        baseUrl,
        categoriesByPost.get(post.id) || [],
        tagsByPost.get(post.id) || [],
        settings.media_cdn_url
      )
    );

    // Add pagination headers
    const headers: Record<string, string> = {
      ...buildPaginationHeaders(
        page,
        perPage,
        totalItems,
        `${baseUrl}/wp-json/wp/v2/posts`
      ),
      'Cache-Control': !user && status === 'publish' && !search
        ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        : 'private, no-store',
    };

    return c.json(formattedPosts, 200, headers);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// GET /wp/v2/posts/:id - Get single post
posts.get('/:id', optionalAuthMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const id = parseInt(c.req.param('id') || '', 10);
    if (!isValidPositiveId(id)) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ? AND post_type = ?')
      .bind(id, 'post')
      .first<Post>();

    if (!post) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    const user = c.get('user') as JWTPayload | undefined;

    if (post.status !== 'publish' && !canViewNonPublicContent(user, post.author_id)) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    // Get categories and tags in parallel
    const [categoryResult, tagResult] = await Promise.all([
      c.env.DB.prepare('SELECT category_id FROM post_categories WHERE post_id = ?')
        .bind(id)
        .all<{ category_id: number }>(),
      c.env.DB.prepare('SELECT tag_id FROM post_tags WHERE post_id = ?')
        .bind(id)
        .all<{ tag_id: number }>()
    ]);
    const categoryIds = categoryResult.results.map((r) => r.category_id);
    const tagIds = tagResult.results.map((r) => r.tag_id);

    // Admin/editor loads and bot/crawler requests should not inflate public view counts or waste D1 writes.
    if (!user && !isBotUserAgent(c.req.header('user-agent'))) {
      runInBackground(
        c,
        c.env.DB.prepare('UPDATE posts SET view_count = view_count + 1 WHERE id = ?')
          .bind(id)
          .run()
      );
    }

    return c.json(
      formatPostResponse(post, baseUrl, categoryIds, tagIds, settings.media_cdn_url),
      200,
      {
        'Cache-Control': !user && post.status === 'publish'
          ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
          : 'private, no-store',
      }
    );
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// POST /wp/v2/posts - Create post
posts.post('/', authMiddleware, requireRole('administrator', 'editor', 'author', 'contributor'), async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user') as JWTPayload;
    const body = await c.req.json();

    const { title, content, excerpt, slug, status, categories, tags, featured_media, featured_image_url, date, sticky } = body;

    if (!title) {
      return createWPError('rest_invalid_param', 'Title is required.', 400);
    }

    // Check if user can publish
    const postStatus = status || 'draft';
    if (!POST_STATUSES.has(postStatus)) {
      return createWPError('rest_invalid_param', 'Invalid post status.', 400);
    }

    if (!canPublishPost(user) && !['draft', 'pending'].includes(postStatus)) {
      return createWPError(
        'rest_cannot_publish',
        'Sorry, you are not allowed to use this post status.',
        403
      );
    }

    // Generate slug using AI if not provided
    let postSlug: string;
    if (slug && slug.trim()) {
      postSlug = slug.trim();
    } else {
      // Use AI to generate slug
      postSlug = await generateSlugWithAI(c.env, title);
    }

    // Ensure slug is unique
    let slugExists = await c.env.DB.prepare('SELECT id FROM posts WHERE slug = ?')
      .bind(postSlug)
      .first();
    let counter = 1;
    const baseSlug = postSlug;
    while (slugExists) {
      postSlug = `${baseSlug}-${counter}`;
      slugExists = await c.env.DB.prepare('SELECT id FROM posts WHERE slug = ?')
        .bind(postSlug)
        .first();
      counter++;
    }

    // Generate excerpt using AI if not provided
    let postExcerpt = excerpt;
    if (!postExcerpt && content) {
      postExcerpt = await generateExcerptWithAI(c.env, title, content);
    }

    const now = new Date().toISOString();
    // Use custom date if provided, otherwise use current time
    const customDate = date ? new Date(date).toISOString() : now;
    const publishedAt = postStatus === 'publish' ? customDate : null;

    // Insert post
    const result = await c.env.DB.prepare(
      `INSERT INTO posts (title, content, excerpt, slug, status, post_type, author_id, featured_media_id, featured_image_url, sticky, published_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        title,
        content || '',
        postExcerpt || '',
        postSlug,
        postStatus,
        'post',
        user.userId,
        featured_media || null,
        featured_image_url || null,
        sticky ? 1 : 0,
        publishedAt,
        now,
        now
      )
      .run();

    const postId = result.meta.last_row_id;

    // Batch insert categories and tags
    const taxonomyStatements: D1PreparedStatement[] = [];
    if (categories && Array.isArray(categories)) {
      for (const categoryId of categories) {
        taxonomyStatements.push(
          c.env.DB.prepare('INSERT OR IGNORE INTO post_categories (post_id, category_id) VALUES (?, ?)').bind(postId, categoryId),
          c.env.DB.prepare('UPDATE categories SET count = count + 1 WHERE id = ?').bind(categoryId)
        );
      }
    }

    if (tags && Array.isArray(tags)) {
      for (const tagId of tags) {
        taxonomyStatements.push(
          c.env.DB.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)').bind(postId, tagId),
          c.env.DB.prepare('UPDATE tags SET count = count + 1 WHERE id = ?').bind(tagId)
        );
      }
    }

    if (taxonomyStatements.length > 0) {
      await c.env.DB.batch(taxonomyStatements);
    }

    // Get the created post
    const createdPost = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ?')
      .bind(postId)
      .first<Post>();

    const formattedPost = formatPostResponse(createdPost!, baseUrl, categories || [], tags || [], settings.media_cdn_url);

    // Trigger webhook asynchronously
    if (postStatus === 'publish') {
      runInBackground(c, sendWebhook(c.env, 'post.published', formattedPost));
    } else {
      runInBackground(c, sendWebhook(c.env, 'post.created', formattedPost));
    }

    return c.json(formattedPost, 201);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// PUT /wp/v2/posts/:id - Update post
posts.put('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const user = c.get('user') as JWTPayload;
    const id = parseInt(c.req.param('id') || '');

    // Check if post exists
    const existingPost = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ? AND post_type = ?')
      .bind(id, 'post')
      .first<Post>();

    if (!existingPost) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    // Check permissions
    if (!(await canEditPost(c, id))) {
      return createWPError(
        'rest_cannot_edit',
        'Sorry, you are not allowed to edit this post.',
        403
      );
    }

    const body = await c.req.json();
    const { title, content, excerpt, slug, status, categories, tags, featured_media, featured_image_url, date, sticky } = body;

    if (status !== undefined && !POST_STATUSES.has(status)) {
      return createWPError('rest_invalid_param', 'Invalid post status.', 400);
    }

    // Contributors can submit drafts for review but cannot make content public or private.
    if (status !== undefined && !canPublishPost(user) && !['draft', 'pending'].includes(status)) {
      return createWPError(
        'rest_cannot_publish',
        'Sorry, you are not allowed to use this post status.',
        403
      );
    }

    const now = new Date().toISOString();
    // Use custom date if provided, otherwise use existing or current time
    let publishedAt = existingPost.published_at;
    if (status === 'publish') {
      if (date) {
        // If custom date is provided, use it
        publishedAt = new Date(date).toISOString();
      } else if (!existingPost.published_at) {
        // If no custom date and post wasn't published before, use current time
        publishedAt = now;
      }
    }

    // Build update query dynamically to avoid undefined values
    const updates: string[] = ['updated_at = ?'];
    const params: any[] = [now];

    if (title !== undefined) {
      updates.push('title = ?');
      params.push(title);
    }

    if (content !== undefined) {
      updates.push('content = ?');
      params.push(content);
    }

    // Handle excerpt - generate with AI if empty or not provided
    let shouldGenerateExcerpt = false;
    let excerptValue = excerpt;

    if (excerpt !== undefined) {
      // If excerpt is explicitly provided
      if (!excerpt || excerpt.trim() === '') {
        // Excerpt is empty, generate with AI
        shouldGenerateExcerpt = true;
      } else {
        // Use provided excerpt
        excerptValue = excerpt;
      }
    } else if (content !== undefined) {
      // Excerpt not provided but content changed, check if existing excerpt is empty
      if (!existingPost.excerpt || existingPost.excerpt.trim() === '') {
        shouldGenerateExcerpt = true;
      }
    }

    if (shouldGenerateExcerpt) {
      const titleForExcerpt = title !== undefined ? title : existingPost.title;
      const contentForExcerpt = content !== undefined ? content : existingPost.content;
      excerptValue = await generateExcerptWithAI(c.env, titleForExcerpt, contentForExcerpt);
    }

    if (excerptValue !== undefined && excerptValue !== excerpt) {
      updates.push('excerpt = ?');
      params.push(excerptValue);
    } else if (excerpt !== undefined) {
      updates.push('excerpt = ?');
      params.push(excerpt);
    }

    // Handle slug - generate with AI if empty or not provided
    if (slug !== undefined) {
      let newSlug: string;
      if (slug && slug.trim()) {
        // Use provided slug, verifying uniqueness to avoid unhandled constraint errors
        newSlug = slug.trim();
        const slugCollision = await c.env.DB.prepare('SELECT id FROM posts WHERE slug = ? AND id != ?')
          .bind(newSlug, id)
          .first();
        if (slugCollision) {
          return createWPError('rest_slug_exists', 'A post or page with this slug already exists.', 400);
        }
      } else {
        // Slug is empty, generate with AI
        const titleForSlug = title !== undefined ? title : existingPost.title;
        newSlug = await generateSlugWithAI(c.env, titleForSlug);

        // Ensure slug is unique
        let slugExists = await c.env.DB.prepare('SELECT id FROM posts WHERE slug = ? AND id != ?')
          .bind(newSlug, id)
          .first();
        let counter = 1;
        const baseSlug = newSlug;
        while (slugExists) {
          newSlug = `${baseSlug}-${counter}`;
          slugExists = await c.env.DB.prepare('SELECT id FROM posts WHERE slug = ? AND id != ?')
            .bind(newSlug, id)
            .first();
          counter++;
        }
      }
      updates.push('slug = ?');
      params.push(newSlug);
    }

    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
      updates.push('published_at = ?');
      params.push(publishedAt);
    }

    if (featured_media !== undefined) {
      updates.push('featured_media_id = ?');
      params.push(featured_media);
    }

    if (featured_image_url !== undefined) {
      const featuredImageUrlValue = featured_image_url === null ? null : String(featured_image_url).trim();
      updates.push('featured_image_url = ?');
      params.push(featuredImageUrlValue || null);
    }

    if (sticky !== undefined) {
      updates.push('sticky = ?');
      params.push(sticky ? 1 : 0);
    }

    const updateQuery = `UPDATE posts SET ${updates.join(', ')} WHERE id = ?`;
    params.push(id);

    await c.env.DB.prepare(updateQuery).bind(...params).run();

    const taxonomyBatch: D1PreparedStatement[] = [];

    // Update categories if provided
    if (categories && Array.isArray(categories)) {
      const oldCategories = await c.env.DB.prepare(
        'SELECT category_id FROM post_categories WHERE post_id = ?'
      )
        .bind(id)
        .all<{ category_id: number }>();

      for (const oldCat of oldCategories.results) {
        taxonomyBatch.push(
          c.env.DB.prepare('UPDATE categories SET count = MAX(count - 1, 0) WHERE id = ?').bind(oldCat.category_id)
        );
      }

      taxonomyBatch.push(c.env.DB.prepare('DELETE FROM post_categories WHERE post_id = ?').bind(id));

      for (const categoryId of categories) {
        taxonomyBatch.push(
          c.env.DB.prepare('INSERT OR IGNORE INTO post_categories (post_id, category_id) VALUES (?, ?)').bind(id, categoryId),
          c.env.DB.prepare('UPDATE categories SET count = count + 1 WHERE id = ?').bind(categoryId)
        );
      }
    }

    // Update tags if provided
    if (tags && Array.isArray(tags)) {
      const oldTags = await c.env.DB.prepare('SELECT tag_id FROM post_tags WHERE post_id = ?')
        .bind(id)
        .all<{ tag_id: number }>();

      for (const oldTag of oldTags.results) {
        taxonomyBatch.push(
          c.env.DB.prepare('UPDATE tags SET count = MAX(count - 1, 0) WHERE id = ?').bind(oldTag.tag_id)
        );
      }

      taxonomyBatch.push(c.env.DB.prepare('DELETE FROM post_tags WHERE post_id = ?').bind(id));

      for (const tagId of tags) {
        taxonomyBatch.push(
          c.env.DB.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)').bind(id, tagId),
          c.env.DB.prepare('UPDATE tags SET count = count + 1 WHERE id = ?').bind(tagId)
        );
      }
    }

    if (taxonomyBatch.length > 0) {
      await c.env.DB.batch(taxonomyBatch);
    }

    // Get updated post, categories, and tags in parallel
    const [updatedPost, categoryResult, tagResult] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>(),
      c.env.DB.prepare('SELECT category_id FROM post_categories WHERE post_id = ?').bind(id).all<{ category_id: number }>(),
      c.env.DB.prepare('SELECT tag_id FROM post_tags WHERE post_id = ?').bind(id).all<{ tag_id: number }>()
    ]);
    const categoryIds = categoryResult.results.map((r) => r.category_id);
    const tagIds = tagResult.results.map((r) => r.tag_id);

    const formattedPost = formatPostResponse(updatedPost!, baseUrl, categoryIds, tagIds, settings.media_cdn_url);

    // Send webhook notifications asynchronously
    if (status === 'publish' && existingPost.status !== 'publish') {
      runInBackground(c, sendWebhook(c.env, 'post.published', formattedPost));
    } else {
      runInBackground(c, sendWebhook(c.env, 'post.updated', formattedPost));
    }

    return c.json(formattedPost);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// POST /wp/v2/posts/:id/restore - Restore post from trash
posts.post('/:id/restore', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';
    const id = parseInt(c.req.param('id') || '');

    const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ? AND post_type = ?')
      .bind(id, 'post')
      .first<Post>();

    if (!post) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    if (!(await canDeletePost(c, id))) {
      return createWPError(
        'rest_cannot_edit',
        'Sorry, you are not allowed to restore this post.',
        403
      );
    }

    if (post.status !== 'trash') {
      return createWPError('rest_invalid_param', 'Post is not in trash.', 400);
    }

    const previousStatusResult = await c.env.DB.prepare(
      'SELECT meta_value FROM post_meta WHERE post_id = ? AND meta_key = ? ORDER BY id DESC LIMIT 1'
    )
      .bind(id, '_previous_status')
      .first<{ meta_value: string | null }>();

    const allowedStatuses = new Set(['publish', 'draft', 'pending', 'private']);
    const restoreStatus = previousStatusResult?.meta_value && allowedStatuses.has(previousStatusResult.meta_value)
      ? previousStatusResult.meta_value
      : 'draft';

    const now = new Date().toISOString();
    const publishedAt = restoreStatus === 'publish' ? (post.published_at || now) : post.published_at;

    await c.env.DB.prepare(
      'UPDATE posts SET status = ?, updated_at = ?, published_at = ? WHERE id = ?'
    )
      .bind(restoreStatus, now, publishedAt, id)
      .run();

    await c.env.DB.prepare('DELETE FROM post_meta WHERE post_id = ? AND meta_key = ?')
      .bind(id, '_previous_status')
      .run();

    const restoredPost = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ?')
      .bind(id)
      .first<Post>();

    const categoryResult = await c.env.DB.prepare(
      'SELECT category_id FROM post_categories WHERE post_id = ?'
    )
      .bind(id)
      .all<{ category_id: number }>();
    const categoryIds = categoryResult.results.map((r) => r.category_id);

    const tagResult = await c.env.DB.prepare('SELECT tag_id FROM post_tags WHERE post_id = ?')
      .bind(id)
      .all<{ tag_id: number }>();
    const tagIds = tagResult.results.map((r) => r.tag_id);

    const formattedPost = formatPostResponse(restoredPost!, baseUrl, categoryIds, tagIds, settings.media_cdn_url);
    runInBackground(c, sendWebhook(c.env, 'post.updated', formattedPost));

    return c.json(formattedPost);
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

// DELETE /wp/v2/posts/:id - Delete post
posts.delete('/:id', authMiddleware, async (c) => {
  try {
    const settings = await getSiteSettings(c.env);
    const baseUrl = settings.site_url || 'http://localhost:8787';

    const id = parseInt(c.req.param('id') || '');
    const force = c.req.query('force') === 'true';

    // Check if post exists
    const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ? AND post_type = ?')
      .bind(id, 'post')
      .first<Post>();

    if (!post) {
      return createWPError('rest_post_invalid_id', 'Invalid post ID.', 404);
    }

    // Check permissions
    if (!(await canDeletePost(c, id))) {
      return createWPError(
        'rest_cannot_delete',
        'Sorry, you are not allowed to delete this post.',
        403
      );
    }

    if (force) {
      // Permanently delete in a single batch
      await c.env.DB.batch([
        c.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(id),
        c.env.DB.prepare('DELETE FROM post_categories WHERE post_id = ?').bind(id),
        c.env.DB.prepare('DELETE FROM post_tags WHERE post_id = ?').bind(id),
        c.env.DB.prepare('DELETE FROM post_meta WHERE post_id = ?').bind(id),
      ]);

      const formattedPost = formatPostResponse(post, baseUrl, [], [], settings.media_cdn_url);
      runInBackground(c, sendWebhook(c.env, 'post.deleted', formattedPost));

      return c.json({ deleted: true, previous: formattedPost });
    } else {
      const now = new Date().toISOString();

      await c.env.DB.batch([
        c.env.DB.prepare('DELETE FROM post_meta WHERE post_id = ? AND meta_key = ?').bind(id, '_previous_status'),
        c.env.DB.prepare('INSERT INTO post_meta (post_id, meta_key, meta_value) VALUES (?, ?, ?)').bind(id, '_previous_status', post.status),
        c.env.DB.prepare('UPDATE posts SET status = ?, updated_at = ? WHERE id = ?').bind('trash', now, id),
      ]);

      const trashedPost = await c.env.DB.prepare('SELECT * FROM posts WHERE id = ?')
        .bind(id)
        .first<Post>();

      const formattedPost = formatPostResponse(trashedPost!, baseUrl, [], [], settings.media_cdn_url);
      runInBackground(c, sendWebhook(c.env, 'post.updated', formattedPost));

      return c.json(formattedPost);
    }
  } catch (error: any) {
    return createWPError('server_error', error.message, 500);
  }
});

export default posts;
