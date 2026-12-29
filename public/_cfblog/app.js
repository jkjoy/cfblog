(() => {
  const search = document.querySelector('.vh-search');
  const searchForm = search?.querySelector('form');
  const searchInput = search?.querySelector('input');
  const searchList = search?.querySelector('[data-search-list]');
  const searchHint = searchList?.querySelector('em');
  const searchItems = Array.from(searchList?.querySelectorAll('.vh-search-item') || []);
  const searchButton = document.querySelector('.search-btn');
  const menuButton = document.querySelector('.menu-btn');
  const mobileSidebar = document.querySelector('.vh-mobilesidebar');
  const backTop = document.querySelector('.vh-back-top');
  const typewriteTarget = document.querySelector('.header-main .desc');
  const momentToggleButtons = Array.from(document.querySelectorAll('[data-moment-toggle]'));

  const syncMomentToggleLabel = (button, expanded) => {
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }
    const count = button.getAttribute('data-comment-count') || '0';
    button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    button.innerHTML = (expanded ? '收起评论 ' : '评论 ') + count;
  };

  const openMomentInteractions = (momentId) => {
    const panel = document.querySelector('[data-moment-interactions][data-moment-id="' + momentId + '"]');
    if (panel instanceof HTMLElement) {
      panel.classList.remove('is-collapsed');
    }
  };

  momentToggleButtons.forEach((button) => {
    const momentId = String(button.getAttribute('data-moment-id') || '');
    const panel = document.querySelector('[data-moment-interactions][data-moment-id="' + momentId + '"]');
    const expanded = panel instanceof HTMLElement ? !panel.classList.contains('is-collapsed') : false;
    syncMomentToggleLabel(button, expanded);

    button.addEventListener('click', () => {
      if (!(button instanceof HTMLButtonElement) || !momentId || !(panel instanceof HTMLElement)) {
        return;
      }
      const isCollapsed = panel.classList.toggle('is-collapsed');
      syncMomentToggleLabel(button, !isCollapsed);
    });
  });

  const openSearch = () => search?.classList.add('active');
  const closeSearch = () => search?.classList.remove('active');
  const closeSidebar = () => mobileSidebar?.classList.remove('active');

  const toggleSidebar = () => {
    mobileSidebar?.classList.toggle('active');
  };

  const syncBackTop = () => {
    if (!backTop) {
      return;
    }
    backTop.classList.toggle('active', window.scrollY > 360);
  };

  const lazyImages = Array.from(document.querySelectorAll('img[data-vh-lz-src]'));
  const activateLazyImage = (img) => {
    const target = img.getAttribute('data-vh-lz-src');
    if (!target) {
      return;
    }
    const markLoaded = () => img.classList.add('loaded');
    if (img.getAttribute('src') === target && img.complete) {
      markLoaded();
      return;
    }
    img.addEventListener('load', markLoaded, { once: true });
    img.setAttribute('src', target);
  };
  if (lazyImages.length) {
    if ('IntersectionObserver' in window) {
      const imageObserver = new IntersectionObserver((entries, observer) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) {
            return;
          }
          const img = entry.target;
          observer.unobserve(img);
          activateLazyImage(img);
        });
      }, { rootMargin: '200px 0px' });
      lazyImages.forEach((img) => imageObserver.observe(img));
    } else {
      lazyImages.forEach(activateLazyImage);
    }
  }

  const articleBodies = Array.from(document.querySelectorAll('article.vh-article-main > main'));
  articleBodies.forEach((articleBody, articleIndex) => {
    if (!(articleBody instanceof HTMLElement)) {
      return;
    }

    const articleImages = Array.from(articleBody.querySelectorAll('img'));
    articleImages.forEach((img, imageIndex) => {
      if (!(img instanceof HTMLImageElement) || img.hasAttribute('data-vh-lightbox-trigger')) {
        return;
      }

      const src = img.currentSrc || img.getAttribute('src') || '';
      if (!src) {
        return;
      }

      const alt = String(
        img.getAttribute('alt') || img.getAttribute('title') || '文章图片 ' + String(imageIndex + 1),
      );
      const wrapperLink = img.closest('a');
      const useWrapperLink =
        wrapperLink instanceof HTMLAnchorElement &&
        wrapperLink.querySelectorAll('img').length === 1 &&
        !String(wrapperLink.textContent || '').trim();
      const trigger = useWrapperLink ? wrapperLink : img;

      if (!(trigger instanceof HTMLElement)) {
        return;
      }

      trigger.classList.add('vh-article-lightbox-trigger');
      trigger.setAttribute('data-vh-lightbox-trigger', '');
      trigger.setAttribute('data-vh-lightbox-group', 'article-' + String(articleIndex + 1));
      trigger.setAttribute('data-vh-lightbox-src', src);
      trigger.setAttribute('data-vh-lightbox-alt', alt);
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-label', alt ? '查看图片：' + alt : '查看大图');

      if (!(trigger instanceof HTMLAnchorElement) && !(trigger instanceof HTMLButtonElement)) {
        trigger.setAttribute('role', 'button');
        trigger.tabIndex = 0;
      }
    });
  });

  const lightboxTriggers = Array.from(document.querySelectorAll('[data-vh-lightbox-trigger]'));
  let isLightboxOpen = () => false;
  let closeLightbox = () => {};
  let showPreviousLightboxItem = () => {};
  let showNextLightboxItem = () => {};

  if (lightboxTriggers.length) {
    const lightbox = document.createElement('div');
    lightbox.className = 'vh-lightbox';
    lightbox.setAttribute('hidden', '');
    lightbox.innerHTML =
      '<div class="vh-lightbox-dialog" role="dialog" aria-modal="true" aria-label="图片预览">' +
      '<div class="vh-lightbox-stage">' +
      '<button type="button" class="vh-lightbox-close" aria-label="关闭预览">关闭</button>' +
      '<button type="button" class="vh-lightbox-nav" data-direction="prev" aria-label="上一张">&lt;</button>' +
      '<figure class="vh-lightbox-figure">' +
      '<img class="vh-lightbox-image" alt="">' +
      '<figcaption class="vh-lightbox-caption"></figcaption>' +
      '</figure>' +
      '<button type="button" class="vh-lightbox-nav" data-direction="next" aria-label="下一张">&gt;</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(lightbox);

    const lightboxImage = lightbox.querySelector('.vh-lightbox-image');
    const lightboxCaption = lightbox.querySelector('.vh-lightbox-caption');
    const lightboxClose = lightbox.querySelector('.vh-lightbox-close');
    const previousButton = lightbox.querySelector('.vh-lightbox-nav[data-direction="prev"]');
    const nextButton = lightbox.querySelector('.vh-lightbox-nav[data-direction="next"]');

    let currentGallery = [];
    let currentIndex = 0;
    let hideTimer = 0;
    let lastActiveElement = null;

    const getGalleryItems = (trigger) => {
      const group = String(trigger.getAttribute('data-vh-lightbox-group') || '');
      if (!group) {
        return [trigger];
      }
      return lightboxTriggers.filter(
        (item) => item instanceof HTMLElement && item.getAttribute('data-vh-lightbox-group') === group,
      );
    };

    const syncLightbox = () => {
      const activeButton = currentGallery[currentIndex];
      if (
        !(activeButton instanceof HTMLElement) ||
        !(lightboxImage instanceof HTMLImageElement) ||
        !(lightboxCaption instanceof HTMLElement) ||
        !(previousButton instanceof HTMLButtonElement) ||
        !(nextButton instanceof HTMLButtonElement)
      ) {
        return;
      }

      const src = String(activeButton.getAttribute('data-vh-lightbox-src') || '');
      const alt = String(activeButton.getAttribute('data-vh-lightbox-alt') || '');
      lightboxImage.setAttribute('src', src);
      lightboxImage.setAttribute('alt', alt);

      const countLabel =
        currentGallery.length > 1 ? String(currentIndex + 1) + ' / ' + String(currentGallery.length) : '';
      lightboxCaption.textContent = [countLabel, alt].filter(Boolean).join(' · ');
      previousButton.disabled = currentGallery.length <= 1;
      nextButton.disabled = currentGallery.length <= 1;
    };

    const showLightboxItem = (nextIndex) => {
      if (!currentGallery.length) {
        return;
      }
      const total = currentGallery.length;
      currentIndex = ((nextIndex % total) + total) % total;
      syncLightbox();
    };

    const openLightbox = (button) => {
      if (!(button instanceof HTMLElement)) {
        return;
      }

      const src = String(button.getAttribute('data-vh-lightbox-src') || '');
      if (!src) {
        return;
      }

      currentGallery = getGalleryItems(button);
      currentIndex = Math.max(currentGallery.indexOf(button), 0);
      lastActiveElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (hideTimer) {
        window.clearTimeout(hideTimer);
        hideTimer = 0;
      }

      syncLightbox();
      lightbox.removeAttribute('hidden');
      document.body.classList.add('vh-lightbox-open');
      window.requestAnimationFrame(() => {
        lightbox.classList.add('active');
      });
      if (lightboxClose instanceof HTMLButtonElement) {
        lightboxClose.focus({ preventScroll: true });
      }
    };

    closeLightbox = () => {
      if (lightbox.hasAttribute('hidden')) {
        return;
      }

      lightbox.classList.remove('active');
      document.body.classList.remove('vh-lightbox-open');
      hideTimer = window.setTimeout(() => {
        lightbox.setAttribute('hidden', '');
        if (lightboxImage instanceof HTMLImageElement) {
          lightboxImage.removeAttribute('src');
        }
        hideTimer = 0;
      }, 200);

      if (lastActiveElement instanceof HTMLElement && lastActiveElement.isConnected) {
        window.setTimeout(() => {
          lastActiveElement.focus({ preventScroll: true });
        }, 0);
      }
    };

    showPreviousLightboxItem = () => {
      showLightboxItem(currentIndex - 1);
    };

    showNextLightboxItem = () => {
      showLightboxItem(currentIndex + 1);
    };

    isLightboxOpen = () => lightbox.classList.contains('active');

    lightboxTriggers.forEach((button) => {
      if (!(button instanceof HTMLElement)) {
        return;
      }

      button.addEventListener('click', (event) => {
        event.preventDefault();
        openLightbox(button);
      });

      if (!(button instanceof HTMLAnchorElement) && !(button instanceof HTMLButtonElement)) {
        button.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') {
            return;
          }
          event.preventDefault();
          openLightbox(button);
        });
      }
    });

    if (lightboxClose instanceof HTMLButtonElement) {
      lightboxClose.addEventListener('click', closeLightbox);
    }

    if (previousButton instanceof HTMLButtonElement) {
      previousButton.addEventListener('click', showPreviousLightboxItem);
    }

    if (nextButton instanceof HTMLButtonElement) {
      nextButton.addEventListener('click', showNextLightboxItem);
    }

    lightbox.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (target.closest('.vh-lightbox-figure') || target.closest('.vh-lightbox-nav') || target.closest('.vh-lightbox-close')) {
        return;
      }
      closeLightbox();
    });
  }

  const maxCollapsedCodeLines = 10;
  const codeBlocks = Array.from(document.querySelectorAll('article.vh-article-main > main pre'));
  codeBlocks.forEach((block) => {
    if (!(block instanceof HTMLElement)) {
      return;
    }

    const code = block.querySelector('code');
    const className = code?.className || '';
    const match = className.match(/language-([a-z0-9+#_-]+)/i) || className.match(/lang-([a-z0-9+#_-]+)/i);
    block.dataset.codeLang = match?.[1] || 'code';

    const computedCodeStyle = window.getComputedStyle(code instanceof HTMLElement ? code : block);
    const computedBlockStyle = window.getComputedStyle(block);
    const fontSize = Number.parseFloat(computedCodeStyle.fontSize) || 16;
    const lineHeight = Number.parseFloat(computedCodeStyle.lineHeight) || fontSize * 1.8;
    const paddingTop = Number.parseFloat(computedBlockStyle.paddingTop) || 0;
    const paddingBottom = Number.parseFloat(computedBlockStyle.paddingBottom) || 0;
    const collapsedHeight = Math.ceil(lineHeight * maxCollapsedCodeLines + paddingTop + paddingBottom);

    if (block.scrollHeight - collapsedHeight > lineHeight * 0.75) {
      block.classList.add('is-code-collapsed');
      block.style.setProperty('--vh-code-collapsed-height', collapsedHeight + 'px');

      const expandOverlay = document.createElement('div');
      expandOverlay.className = 'code-expand-overlay';
      expandOverlay.setAttribute('aria-hidden', 'true');

      const expandButton = document.createElement('button');
      expandButton.type = 'button';
      expandButton.className = 'code-expand-button';
      expandButton.setAttribute('aria-label', '展开全部代码');
      expandButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 15.25a1 1 0 0 1-.71-.29l-4.5-4.5a1 1 0 1 1 1.42-1.42L12 12.83l3.79-3.79a1 1 0 1 1 1.42 1.42l-4.5 4.5a1 1 0 0 1-.71.29Z"></path></svg>';
      expandButton.addEventListener('click', () => {
        block.classList.remove('is-code-collapsed');
        block.style.removeProperty('--vh-code-collapsed-height');
        expandOverlay.remove();
        expandButton.remove();
      });

      block.append(expandOverlay, expandButton);
    }

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'code-copy-button';
    copyButton.textContent = '复制';
    copyButton.addEventListener('click', async () => {
      const text = code?.textContent || block.textContent || '';
      if (!text.trim()) {
        return;
      }

      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'absolute';
          textarea.style.left = '-9999px';
          document.body.appendChild(textarea);
          textarea.select();
          document.execCommand('copy');
          textarea.remove();
        }

        copyButton.textContent = '已复制';
        copyButton.classList.add('is-copied');
        window.setTimeout(() => {
          copyButton.textContent = '复制';
          copyButton.classList.remove('is-copied');
        }, 1400);
      } catch (error) {
        console.error('copy failed', error);
      }
    });
    block.appendChild(copyButton);
  });

  const filterSearchList = () => {
    if (!(searchInput instanceof HTMLInputElement)) {
      return;
    }
    const keyword = searchInput.value.trim().toLowerCase();
    let visibleCount = 0;

    searchItems.forEach((item) => {
      const matched = !keyword || item.textContent.toLowerCase().includes(keyword);
      item.style.display = matched ? '' : 'none';
      if (matched) {
        visibleCount += 1;
      }
    });

    if (searchHint) {
      if (!keyword) {
        searchHint.textContent = '输入关键词后按回车搜索全部文章';
        searchHint.style.display = searchItems.length ? 'none' : '';
        return;
      }

      if (visibleCount) {
        searchHint.style.display = 'none';
        return;
      }

      searchHint.textContent = '没有本地匹配，按回车搜索全部文章';
      searchHint.style.display = '';
    }
  };

  if (searchButton) {
    searchButton.addEventListener('click', openSearch);
  }

  if (search) {
    search.addEventListener('click', (event) => {
      if (event.target === search) {
        closeSearch();
      }
    });
  }

  if (searchInput instanceof HTMLInputElement) {
    searchInput.addEventListener('input', filterSearchList);
  }

  if (searchForm instanceof HTMLFormElement) {
    searchForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!(searchInput instanceof HTMLInputElement)) {
        return;
      }
      const keyword = searchInput.value.trim();
      if (!keyword) {
        return;
      }
      window.location.href = '/archives?q=' + encodeURIComponent(keyword);
    });
  }

  if (menuButton) {
    menuButton.addEventListener('click', toggleSidebar);
  }

  if (mobileSidebar) {
    mobileSidebar.addEventListener('click', (event) => {
      if (event.target === mobileSidebar) {
        closeSidebar();
      }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (isLightboxOpen()) {
      if (event.key === 'Escape') {
        closeLightbox();
        return;
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        showPreviousLightboxItem();
        return;
      }

      if (event.key === 'ArrowRight') {
        event.preventDefault();
        showNextLightboxItem();
        return;
      }
    }

    if (event.key === 'Escape') {
      closeSearch();
      closeSidebar();
    }
  });

  if (backTop) {
    backTop.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  syncBackTop();
  window.addEventListener('scroll', syncBackTop, { passive: true });

  if (typewriteTarget instanceof HTMLElement) {
    let messages = [];
    try {
      messages = JSON.parse(typewriteTarget.dataset.typewrite || '[]');
    } catch {
      messages = [];
    }

    if (!Array.isArray(messages) || !messages.length) {
      typewriteTarget.textContent = typewriteTarget.dataset.fallback || '';
    } else {
      let messageIndex = 0;
      let characterIndex = 0;
      let deleting = false;

      const step = () => {
        const current = String(messages[messageIndex] || '');
        if (!deleting) {
          characterIndex += 1;
        } else {
          characterIndex -= 1;
        }

        typewriteTarget.textContent = current.slice(0, characterIndex);

        if (!deleting && characterIndex >= current.length) {
          deleting = true;
          window.setTimeout(step, 1500);
          return;
        }

        if (deleting && characterIndex <= 0) {
          deleting = false;
          messageIndex = (messageIndex + 1) % messages.length;
        }

        window.setTimeout(step, deleting ? 42 : 88);
      };

      step();
    }
  }

  const commentJumpLinks = Array.from(document.querySelectorAll('[data-comment-jump]'));
  commentJumpLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
      const targetId = String(link.getAttribute('data-comment-jump') || '');
      const targetForm = targetId ? document.getElementById(targetId) : null;
      if (!(targetForm instanceof HTMLFormElement)) {
        return;
      }
      event.preventDefault();
      targetForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const textarea = targetForm.querySelector('textarea[name="content"]');
      window.setTimeout(() => {
        if (textarea instanceof HTMLTextAreaElement) {
          textarea.focus({ preventScroll: true });
        }
      }, 240);
    });
  });

  const commentForms = Array.from(document.querySelectorAll('[data-comment-form]'));
  commentForms.forEach((commentForm) => {
    if (!(commentForm instanceof HTMLFormElement)) {
      return;
    }

    const formId = commentForm.id;
    const status = commentForm.querySelector('[data-comment-status]');
    const parentInput = commentForm.querySelector('[data-comment-parent]');
    const replyMeta = commentForm.querySelector('[data-comment-reply-meta]');
    const replyText = commentForm.querySelector('[data-comment-reply-text]');
    const replyCancel = commentForm.querySelector('[data-comment-reply-cancel]');
    const submitButton = commentForm.querySelector('[data-comment-submit]');
    const submitLabel = submitButton?.querySelector('span') || submitButton;
    const defaultSubmitText = String(submitLabel?.textContent || '提交评论');
    const replyButtons = Array.from(
      document.querySelectorAll('[data-comment-reply][data-comment-form-target="' + formId + '"]'),
    );
    const commentTextarea = commentForm.querySelector('textarea[name="content"]');

    const setSubmitting = (submitting) => {
      if (submitButton instanceof HTMLButtonElement) {
        submitButton.disabled = submitting;
        submitButton.setAttribute('aria-busy', submitting ? 'true' : 'false');
      }
      if (submitLabel instanceof HTMLElement) {
        submitLabel.textContent = submitting ? '提交中…' : defaultSubmitText;
      }
    };

    const resetReplyState = () => {
      if (parentInput instanceof HTMLInputElement) {
        parentInput.value = '0';
      }
      if (replyMeta instanceof HTMLElement) {
        replyMeta.classList.add('is-hidden');
      }
      if (replyText instanceof HTMLElement) {
        replyText.textContent = '正在回复';
      }
    };

    replyButtons.forEach((button) => {
      button.addEventListener('click', () => {
        const commentId = String(button.getAttribute('data-comment-id') || '0');
        const author = String(button.getAttribute('data-comment-author') || '该评论');
        const momentId = String(commentForm.dataset.momentId || '');

        if (parentInput instanceof HTMLInputElement) {
          parentInput.value = commentId;
        }
        if (replyText instanceof HTMLElement) {
          replyText.textContent = '正在回复 @' + author;
        }
        if (replyMeta instanceof HTMLElement) {
          replyMeta.classList.remove('is-hidden');
        }

        if (momentId) {
          openMomentInteractions(momentId);
        }

        commentForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
        window.setTimeout(() => {
          if (commentTextarea instanceof HTMLTextAreaElement) {
            commentTextarea.focus({ preventScroll: true });
          }
        }, 220);
      });
    });

    if (replyCancel instanceof HTMLButtonElement) {
      replyCancel.addEventListener('click', resetReplyState);
    }

    commentForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submitButton instanceof HTMLButtonElement && submitButton.disabled) {
        return;
      }

      const formData = new FormData(commentForm);
      const kind = String(commentForm.dataset.commentKind || 'post');
      const postId = Number(commentForm.dataset.postId || '0');
      const momentId = Number(commentForm.dataset.momentId || '0');
      const parentId = Number(formData.get('parent') || '0');
      const payload = {
        parent: parentId || undefined,
        author_name: String(formData.get('author_name') || '').trim(),
        author_email: String(formData.get('author_email') || '').trim(),
        author_url: String(formData.get('author_url') || '').trim(),
        content: String(formData.get('content') || '').trim(),
        turnstile_token: String(formData.get('cf-turnstile-response') || '').trim(),
        website: String(formData.get('website') || '').trim(),
      };

      if (!payload.content) {
        if (status) {
          status.textContent = '评论内容不能为空。';
          status.dataset.state = 'error';
        }
        return;
      }

      const endpoint =
        kind === 'moment'
          ? '/wp-json/wp/v2/moments/' + momentId + '/comments'
          : '/wp-json/wp/v2/comments';
      const requestBody =
        kind === 'moment'
          ? payload
          : {
              post: postId,
              ...payload,
            };

      if (kind === 'post' && !postId) {
        if (status) {
          status.textContent = '缺少文章 ID。';
          status.dataset.state = 'error';
        }
        return;
      }

      if (kind === 'moment' && !momentId) {
        if (status) {
          status.textContent = '缺少动态 ID。';
          status.dataset.state = 'error';
        }
        return;
      }

      setSubmitting(true);
      if (status) {
        status.textContent = '正在提交评论...';
        status.dataset.state = '';
      }

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(errorData.message || '评论提交失败，请稍后重试。');
        }

        const result = await response.json().catch(() => ({}));
        const commentStatus = String(result?.status || 'approved');

        commentForm.reset();
        resetReplyState();
        if (status) {
          status.textContent =
            commentStatus === 'approved'
              ? '评论已发布，页面即将刷新。'
              : '评论已提交，正在等待审核。';
          status.dataset.state = 'success';
        }
        if (commentStatus === 'approved') {
          window.setTimeout(() => window.location.reload(), 900);
        } else {
          setSubmitting(false);
        }
      } catch (error) {
        setSubmitting(false);
        if (status) {
          status.textContent = error instanceof Error ? error.message : '评论提交失败，请稍后重试。';
          status.dataset.state = 'error';
        }
      }
    });
  });

  const likedMomentKey = 'cfblog-liked-moments';
  const likedMomentIds = new Set(
    (() => {
      try {
        const parsed = JSON.parse(localStorage.getItem(likedMomentKey) || '[]');
        return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
      } catch {
        return [];
      }
    })(),
  );

  const persistLikedMoments = () => {
    localStorage.setItem(likedMomentKey, JSON.stringify([...likedMomentIds]));
  };

  const likeButtons = Array.from(document.querySelectorAll('[data-moment-like]'));
  likeButtons.forEach((button) => {
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }

    const momentId = String(button.dataset.momentId || '');
    const countNode = button.querySelector('[data-moment-like-count]');

    const syncButton = () => {
      const liked = likedMomentIds.has(momentId);
      button.classList.toggle('is-liked', liked);
      button.dataset.liked = liked ? 'true' : 'false';
    };

    syncButton();

    button.addEventListener('click', async () => {
      if (!momentId || button.dataset.pending === 'true') {
        return;
      }

      const liked = likedMomentIds.has(momentId);
      button.dataset.pending = 'true';

      try {
        const response = await fetch('/wp-json/wp/v2/moments/' + momentId + '/like', {
          method: liked ? 'DELETE' : 'POST',
        });

        if (!response.ok) {
          throw new Error('点赞失败，请稍后重试。');
        }

        const data = await response.json();
        if (liked) {
          likedMomentIds.delete(momentId);
        } else {
          likedMomentIds.add(momentId);
        }
        persistLikedMoments();
        syncButton();

        if (countNode instanceof HTMLElement) {
          countNode.textContent = String(data.like_count || 0);
        }
      } catch (error) {
        console.error(error);
      } finally {
        delete button.dataset.pending;
      }
    });
  });
})();
