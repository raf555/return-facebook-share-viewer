// FB Share Revealer — content script
// MV3, world: MAIN, run_at: document_start
// Injects a "N shares" link on every FB post with shares.
// Hover → tooltip preview. Click → paginated modal of sharers.

// ─── Debug flag ───────────────────────────────────────────────────────────────
// true  → logs to console + captures graphql responses into window.__feedBodies
// false → silent
// The popup's "Debug logging" switch also turns this on (see Settings below).
window.__FBSR_DEBUG = false;

// ─── Settings ─────────────────────────────────────────────────────────────────
// This script runs in the MAIN world, which has no chrome.storage. bridge.js
// runs in the ISOLATED world, reads the popup's settings and sends them here
// as a JSON string on a document event. Whichever script loads first, one of
// the two sends reaches the other: bridge.js pushes once after reading
// storage, and answers each fbsr:settings-request.
window.__fbsrSettingsReady = new Promise((resolve) => {
  document.addEventListener('fbsr:settings', (e) => {
    let s;
    try { s = JSON.parse(e.detail); } catch (err) { return; }
    window.__FBSR_OFF = !s.enabled;
    if (s.debug) window.__FBSR_DEBUG = true;
    if (s.disableSeeding) window.__FBSR_DISABLE_SEEDING = true;
    window.__FBSR_NO_PREVIEW = s.hoverPreview === false;
    resolve();
  });
  // Without a reply (bridge.js missing, or orphaned after the extension
  // reloaded), run with the defaults above.
  setTimeout(resolve, 2000);
});
document.dispatchEvent(new CustomEvent('fbsr:settings-request'));

// ─── Network intercept ────────────────────────────────────────────────────────
// Runs at document_start before FB's own scripts. Patches XHR to read every
// /api/graphql/ response and build two maps:
//   __fbsrPfbidMap     : various IDs → feedback target (pfbid or numeric post id)
//   __fbsrShareCountMap: feedback target → cached share count
(function installIntercept() {
  if (window.__fbsrPfbidMap) return;

  const pfbidMap = new Map();
  const shareCountMap = new Map();
  window.__fbsrPfbidMap = pfbidMap;
  window.__fbsrShareCountMap = shareCountMap;

  // ── Helpers ─────────────────────────────────────────────────────────────────

  // Given a post-shaped object, return its feedback target or null.
  // Accepts pfbid (from wwwURL or permalink_url) or a numeric group post id.
  function extractTarget(obj) {
    const www = obj.wwwURL;
    if (typeof www === 'string') {
      const m = www.match(/pfbid[A-Za-z0-9]+/);
      if (m) return m[0];
    }
    const pl = obj.permalink_url;
    if (typeof pl === 'string') {
      const m = pl.match(/pfbid[A-Za-z0-9]+/);
      if (m) return m[0];
      const g = pl.match(/\/groups\/[^/]+\/posts\/(\d+)/);
      if (g) return g[1];
    }
    return null;
  }

  // Id of the video when a story's own permalink is a video or reel URL. A
  // reshare's own permalink is a normal post URL, so it returns null there.
  function ownVideoId(story) {
    for (const url of [story.wwwURL, story.permalink_url]) {
      if (typeof url !== 'string') continue;
      const m = url.match(/\/reel\/(\d+)|\/watch\/?\?(?:.*&)?v=(\d+)|\/videos\/(?:[^/]+\/)?(\d+)/);
      if (m) return m[1] || m[2] || m[3];
    }
    return null;
  }

  // Walk the share_count field, skipping attached_story to avoid picking up
  // the original post's count when this object is a reshare.
  function findShareCount(o) {
    if (!o || typeof o !== 'object') return null;
    if (o.share_count && typeof o.share_count.count === 'number') return o.share_count.count;
    for (const k in o) {
      if (k === 'attached_story') continue;
      const r = findShareCount(o[k]);
      if (r !== null) return r;
    }
    return null;
  }

  // Recursively index post objects. insideAttachedStory prevents us from
  // treating the embedded original's IDs as keys for the outer reshare.
  // outerPostId is the post_id of the nearest enclosing story, if any.
  function indexResponse(obj, insideAttachedStory, outerPostId) {
    if (!obj || typeof obj !== 'object') return;

    // "video:<id>" is a post in its own right, "embedded:<id>" was seen inside
    // a reshare. getFeedbackTarget uses these to tell the two apart. A reshare
    // nests the original under several keys, always with another post_id; FB
    // also nests a post inside itself, with the same one. Profile timelines
    // send some stories without a post_id; nested ones can't be told apart, so
    // skip those.
    if (typeof obj.post_id === 'string' || obj.__typename === 'Story') {
      const videoId = ownVideoId(obj);
      if (videoId && (obj.post_id || !outerPostId)) {
        const isEmbedded = outerPostId && obj.post_id !== outerPostId;
        pfbidMap.set(`${isEmbedded ? 'embedded' : 'video'}:${videoId}`, videoId);
      }
    }

    if (!insideAttachedStory && typeof obj.post_id === 'string') {
      const target = extractTarget(obj);
      if (target) {
        pfbidMap.set(obj.post_id, target);

        // Group composite key "group:<groupId>:<actorId>":
        // needed when the DOM only exposes /groups/<id>/user/<uid>/ links.
        const pl = obj.permalink_url;
        if (typeof pl === 'string' && /\/groups\/[^/]+\/posts\/\d+/.test(pl)) {
          const actorId = obj.actors && obj.actors[0] && obj.actors[0].id;
          if (actorId) {
            const slugId = (pl.match(/\/groups\/([^/]+)\//) || [])[1];
            const numericId = obj.feedback &&
              obj.feedback.associated_group &&
              obj.feedback.associated_group.id;
            if (slugId) pfbidMap.set(`group:${slugId}:${actorId}`, target);
            if (numericId && numericId !== slugId) pfbidMap.set(`group:${numericId}:${actorId}`, target);
          }
        }

        // No-overwrite: index attached_story's own post_id pointing back to the
        // reshare's target only if that slot is unclaimed (first-seen wins).
        if (obj.attached_story && obj.attached_story.post_id &&
          !pfbidMap.has(obj.attached_story.post_id)) {
          pfbidMap.set(obj.attached_story.post_id, target);
        }
      }
    }

    const postId = typeof obj.post_id === 'string' ? obj.post_id : outerPostId;
    for (const k in obj) {
      const v = obj[k];
      if (v && typeof v === 'object') {
        indexResponse(v, insideAttachedStory || k === 'attached_story', postId);
      }
    }
  }

  // Walk feed edges to index share counts via comet_sections.
  function indexShareCounts(obj) {
    if (!obj || typeof obj !== 'object') return;
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      const story = node.comet_sections && node.comet_sections.content && node.comet_sections.content.story;
      if (story && typeof story.post_id === 'string') {
        const target = extractTarget(story) || extractTarget(node);
        if (target) {
          const count = findShareCount(node.comet_sections);
          if (count !== null) shareCountMap.set(target, count);
        }
      }
      // Story-based shape (profile timeline, reel pages, etc) — no post_id,
      // but has a feedback.id (base64 of "feedback:<storyId>") and a
      // share_count somewhere within. Extract the storyId and key the count
      // by it. We do NOT index by attachment media ids (video/photo) because
      // when someone reshares the media, the reshare post's DOM also has
      // that media id, and mapping it back would show the ORIGINAL's count
      // on the reshare card.
      if (node.__typename === 'Story' && node.feedback && typeof node.feedback.id === 'string') {
        const decoded = decodeBase64Maybe(node.feedback.id);
        const m = decoded && decoded.match(/^feedback:(\d+)/);
        if (m) {
          const storyId = m[1];
          const count = findShareCount(node);
          if (count !== null) shareCountMap.set(storyId, count);
        }
      }
      for (const k in node) {
        if (k === 'attached_story') continue;
        if (node[k] && typeof node[k] === 'object') visit(node[k]);
      }
    }
    visit(obj);
  }

  function decodeBase64Maybe(s) {
    if (!s || typeof s !== 'string') return null;
    if (!/^[A-Za-z0-9+/=]+$/.test(s)) return null;
    try { return atob(s); } catch (e) { return null; }
  }

  function onGraphQLResponse(text) {
    if (!text || window.__FBSR_OFF) return;
    // Loose gate: process if there's anything indexable. Profile timeline
    // responses have no pfbid (Story-based shape) but do contain share_count.
    if (text.indexOf('pfbid') === -1 &&
        text.indexOf('/groups/') === -1 &&
        text.indexOf('share_count') === -1) return;
    const before = pfbidMap.size;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        indexResponse(obj, false);
        indexShareCounts(obj);
      } catch (e) { /* ignore */ }
    }
    if (pfbidMap.size > before) {
      const cb = window.__fbsrOnMapUpdate;
      if (typeof cb === 'function') try { cb(); } catch (e) { /* ignore */ }
    }
  }

  // Exposed for inline-script seeding from fbsrMain
  window.__fbsrIndexObject = function (obj) {
    const before = pfbidMap.size;
    try { indexResponse(obj, false); indexShareCounts(obj); } catch (e) { /* ignore */ }
    const added = pfbidMap.size - before;
    if (added > 0) {
      const cb = window.__fbsrOnMapUpdate;
      if (typeof cb === 'function') try { cb(); } catch (e) { /* ignore */ }
    }
    return added;
  };

  // ── XHR patch ───────────────────────────────────────────────────────────────
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__fbsrUrl = url;
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    if (window.__FBSR_DEBUG) this.__fbsrSentBody = body;
    if (this.__fbsrUrl && String(this.__fbsrUrl).indexOf('/api/graphql') !== -1) {
      this.addEventListener('load', () => {
        if (this.status !== 200 || !this.responseText) return;
        try { onGraphQLResponse(this.responseText); } catch (e) { /* ignore */ }
        if (window.__FBSR_DEBUG) {
          try {
            if (!window.__feedBodies) window.__feedBodies = [];
            let name = '?';
            try { name = new URLSearchParams(this.__fbsrSentBody || '').get('fb_api_req_friendly_name') || '?'; } catch (e) { /* ignore */ }
            if (window.__feedBodies.length >= 50) window.__feedBodies.shift();
            window.__feedBodies.push({ friendlyName: name, size: this.responseText.length, text: this.responseText, via: 'xhr' });
          } catch (e) { /* ignore */ }
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ── fetch patch ─────────────────────────────────────────────────────────────
  // The extension's own callGraphQL uses fetch(), so the XHR patch above never
  // sees those calls. We also patch fetch so __feedBodies captures everything,
  // and so future debugging sees responses regardless of how FB issued them.
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isGraphQL = url.indexOf('/api/graphql') !== -1;
    const sentBody = init && init.body;
    const p = origFetch.apply(this, arguments);
    if (!isGraphQL) return p;
    return p.then(async (res) => {
      try {
        const clone = res.clone();
        const text = await clone.text();
        try { onGraphQLResponse(text); } catch (e) { /* ignore */ }
        if (window.__FBSR_DEBUG) {
          if (!window.__feedBodies) window.__feedBodies = [];
          let name = '?';
          try { name = new URLSearchParams(typeof sentBody === 'string' ? sentBody : '').get('fb_api_req_friendly_name') || '?'; } catch (e) { /* ignore */ }
          if (window.__feedBodies.length >= 50) window.__feedBodies.shift();
          window.__feedBodies.push({ friendlyName: name, size: text.length, text, via: 'fetch' });
        }
      } catch (e) { /* ignore */ }
      return res;
    });
  };

  console.log('[FBSR] intercept installed' + (window.__FBSR_DEBUG ? ' [debug]' : ''));
})();

// ─── Main ─────────────────────────────────────────────────────────────────────
function fbsrMain() {
  // Reads the flag on each call so setting it from the console works mid-session
  const log = (...a) => { if (window.__FBSR_DEBUG) console.log('[FBSR]', ...a); };
  // Warnings and errors also go to bridge.js, which keeps the last few for the
  // popup's "Copy debug info" button, with or without debug mode.
  const report = (level, a) => {
    const message = a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ');
    document.dispatchEvent(new CustomEvent('fbsr:log', { detail: JSON.stringify({ level, message }) }));
  };
  const warn = (...a) => { report('warn', a); if (window.__FBSR_DEBUG) console.warn('[FBSR]', ...a); };
  const err = (...a) => { report('error', a); console.error('[FBSR]', ...a); };

  // ── Tokens ──────────────────────────────────────────────────────────────────
  let tokens = null;

  function getTokens() {
    if (tokens) return tokens;
    const html = document.documentElement.innerHTML;
    const fbDtsg = (html.match(/"DTSGInitData",\[\],\{"token":"([^"]+)"/) || [])[1] ||
      (html.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/) || [])[1] ||
      (html.match(/name="fb_dtsg" value="([^"]+)"/) || [])[1];
    const lsd = (html.match(/"LSD",\[\],\{"token":"([^"]+)"/) || [])[1];
    const userId = (document.cookie.match(/c_user=(\d+)/) || [])[1];
    if (!fbDtsg || !userId) return null;
    const jazoest = '2' + [...fbDtsg].reduce((s, c) => s + c.charCodeAt(0), 0);
    tokens = { fbDtsg, lsd: lsd || '', userId, jazoest };
    return tokens;
  }

  if (!getTokens()) { err('no tokens — are you logged in?'); return; }

  // ── GraphQL ─────────────────────────────────────────────────────────────────

  async function callGraphQL(friendlyName, docId, variables) {
    const t = getTokens();
    if (!t) throw new Error('no tokens');
    const body = new URLSearchParams({
      av: t.userId, __user: t.userId, __a: '1', __req: '1',
      fb_dtsg: t.fbDtsg, jazoest: t.jazoest, lsd: t.lsd,
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: friendlyName,
      server_timestamps: 'true',
      variables: JSON.stringify(variables),
      doc_id: docId,
    });
    const res = await fetch('https://www.facebook.com/api/graphql/', {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-fb-friendly-name': friendlyName, 'x-fb-lsd': t.lsd },
      body: body.toString(),
    });
    const text = await res.text();
    const json = JSON.parse(text.replace(/^for \(;;\);/, '').split('\n')[0]);
    log(`← ${friendlyName}`, json.errors ? { errors: json.errors } : 'ok');
    return json;
  }

  // Shared relay provider flags (required by FB's query schema)
  const RELAY_VARS = {
    __relay_internal__pv__CometFeedStory_enable_reactor_facepilerelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_post_permalink_white_space_clickrelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider: false,
    __relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider: false,
    __relay_internal__pv__IsWorkUserrelayprovider: false,
    __relay_internal__pv__GHLShouldChangeSponsoredDataFieldNamerelayprovider: true,
    __relay_internal__pv__TestPilotShouldIncludeDemoAdUseCaserelayprovider: false,
    __relay_internal__pv__FBReels_deprecate_short_form_video_context_gkrelayprovider: true,
    __relay_internal__pv__GHLShouldChangeAdIdFieldNamerelayprovider: true,
    __relay_internal__pv__FBReels_enable_view_dubbed_audio_type_gkrelayprovider: true,
    __relay_internal__pv__CometFeedShareMedia_shouldPrefetchShareImagerelayprovider: false,
    __relay_internal__pv__CometImmersivePhotoCanUserDisable3DMotionrelayprovider: false,
    __relay_internal__pv__WorkCometIsEmployeeGKProviderrelayprovider: false,
    __relay_internal__pv__IsMergQAPollsrelayprovider: false,
    __relay_internal__pv__FBReelsMediaFooter_comet_enable_reels_ads_gkrelayprovider: true,
    __relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider: false,
    __relay_internal__pv__CometUFICommentAutoTranslationTyperelayprovider: 'ORIGINAL',
    __relay_internal__pv__CometUFIShareActionMigrationrelayprovider: true,
    __relay_internal__pv__CometUFISingleLineUFIrelayprovider: true,
    __relay_internal__pv__relay_provider_comet_ufi_ssr_seo_deferrelayprovider: true,
    __relay_internal__pv__CometUFI_dedicated_comment_routable_dialog_gkrelayprovider: true,
  };

  function queryTooltip(target) {
    return callGraphQL('CometUFISharesCountTooltipContentQuery', '9843821265734688',
      { feedbackTargetID: target });
  }

  function queryDialog(target) {
    return callGraphQL('CometResharesDialogQuery', '26194058653607577', {
      count: 10, feedbackID: target, feedbackSource: 1,
      feedLocation: 'SHARE_OVERLAY', privacySelectorRenderLocation: 'COMET_STREAM',
      renderLocation: 'reshares_dialog', scale: 1, ...RELAY_VARS,
    });
  }

  function queryPagination(feedbackBase64Id, cursor) {
    return callGraphQL('CometResharesFeedPaginationQuery', '36071431812455144', {
      count: 10, cursor, feedLocation: 'SHARE_OVERLAY', feedbackSource: 1,
      focusCommentID: null, privacySelectorRenderLocation: 'COMET_STREAM',
      referringStoryRenderLocation: null, renderLocation: 'reshares_dialog',
      scale: 1, useDefaultActor: false, id: feedbackBase64Id, ...RELAY_VARS,
    });
  }

  // ── Post identification ──────────────────────────────────────────────────────
  // Returns a feedback target for the given post container, or null.

  // Extracts the FB profile slug from a facebook.com URL.
  // Returns "username" for /username/... or "id:123" for /profile.php?id=123.
  // Returns null if the URL doesn't identify a profile.
  function extractSlugFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      if (url.hostname && !url.hostname.endsWith('facebook.com')) return null;
      // /permalink.php and /story.php carry the poster's numeric id in ?id=,
      // which is how posts by profile.php users (no username) link to themselves
      if (url.pathname === '/profile.php' || url.pathname === '/permalink.php' || url.pathname === '/story.php') {
        const id = url.searchParams.get('id');
        return id ? `id:${id}` : null;
      }
      const m = url.pathname.match(/^\/([^/]+)/);
      if (!m) return null;
      const seg = m[1];
      // Skip FB system routes — these aren't user slugs
      const reserved = new Set([
        'photo', 'photos', 'watch', 'reel', 'groups', 'pages', 'events',
        'marketplace', 'gaming', 'stories', 'permalink.php', 'story.php',
        'home.php', 'profile.php', 'public', 'pg', 'people', 'video',
        'videos', 'help', 'business', 'login', 'logout', 'settings',
      ]);
      if (reserved.has(seg)) return null;
      return seg;
    } catch (e) {
      return null;
    }
  }

  // Returns the resharer/poster's profile slug — the user whose name appears
  // at the top of the post. We use [data-ad-rendering-role="profile_name"]
  // which FB places exactly on the OUTER actor's name container, not on any
  // embedded original's actor. Falls back to the first profile-style link if
  // the rendering role isn't present (older layouts).
  function getActorSlug(article) {
    const nameEl = article.querySelector('[data-ad-rendering-role="profile_name"]');
    if (nameEl) {
      const a = nameEl.querySelector('a[href]');
      if (a) {
        const slug = extractSlugFromHref(a.getAttribute('href'));
        if (slug) return slug;
      }
    }
    // Fallback: first role=link anchor that resolves to a profile slug.
    for (const a of article.querySelectorAll('a[role="link"][href]')) {
      const slug = extractSlugFromHref(a.getAttribute('href'));
      if (slug) return slug;
    }
    return null;
  }

  // Reads the share count from server-rendered inline scripts without
  // calling the API. Used as a fallback when the API is rate-limited.
  // Searches for "share_count":{"count":N} within 2KB of the target id.
  function readInlineShareCount(target) {
    if (!target) return null;
    for (const s of document.querySelectorAll('script:not([src])')) {
      const txt = s.textContent;
      if (!txt || txt.indexOf('share_count') === -1) continue;
      // Find each occurrence of the target id, then look for a share_count
      // nearby (in either direction since FB JSON ordering varies).
      let pos = 0;
      while ((pos = txt.indexOf(String(target), pos)) !== -1) {
        const ctx = txt.slice(Math.max(0, pos - 2000), pos + 2000);
        const m = ctx.match(/"share_count":\{"count":(\d+)\}/);
        if (m) return parseInt(m[1], 10);
        pos += String(target).length;
      }
    }
    // The number beside the Share button is not used: FB formats it per
    // language ("1.2K", "1,2 rb"), so it can't be parsed reliably.
    return null;
  }

  function getFeedbackTarget(article) {
    // Reels viewer: each reel carries its own id, and the URL only names the
    // one currently on screen
    if (reelUnits.has(article)) {
      const v = article.querySelector('[data-video-id]');
      return v ? v.getAttribute('data-video-id') : null;
    }

    // Standalone pages: target comes from the URL (one post per page)
    // The photo/video viewer renders its post outside [role="main"], both as a
    // dialog over the feed and as a standalone page. Feed posts inside main
    // never belong to the URL, even when the viewer opens over them.
    const path = location.pathname;
    const urlIsOurs = !article.closest('[role="main"]');
    if (urlIsOurs) {
      if (path.startsWith('/watch')) {
        const v = new URLSearchParams(location.search).get('v');
        if (v) return v;
      }
      if (path.startsWith('/photo')) {
        const fbid = new URLSearchParams(location.search).get('fbid');
        if (fbid) return fbid;
      }
      if (path.startsWith('/reel/')) {
        const m = path.match(/^\/reel\/(\d+)/);
        if (m) return m[1];
      }
      // /<user>/videos/<id> — profile video pages
      {
        const m = path.match(/\/videos\/(\d+)/);
        if (m) return m[1];
      }
    }
    const html = article.outerHTML;

    // /groups/<gid>/?multi_permalinks=<postId> — group single-post permalink
    // (alternative format alongside /groups/<gid>/posts/<id>/). FB opens it as
    // a dialog over the group feed, so only the post that links to its own id
    // is the permalinked one; every other post on the page falls through.
    if (path.startsWith('/groups/')) {
      const mp = new URLSearchParams(location.search).get('multi_permalinks');
      if (mp && html.includes(mp)) return mp;
    }

    // 1. pfbid in DOM. When this article is a reshare, the embedded original
    //    may have its own pfbid hydrated into the DOM (when the user hovers
    //    it). That pfbid belongs to a DIFFERENT user. Using it would show the
    //    original's share count on the reshare card.
    //
    //    Fix: find the resharer's profile slug (first actor link in the
    //    article header) and only accept pfbid anchors whose URL slug matches.
    //    If none match, fall through to map-based lookups.
    const pfbidAnchors = article.querySelectorAll('a[href*="pfbid"]');
    if (pfbidAnchors.length > 0) {
      const resharerSlug = getActorSlug(article);
      for (const a of pfbidAnchors) {
        const href = a.getAttribute('href') || '';
        const pfbid = (href.match(/pfbid[A-Za-z0-9]+/) || [])[0];
        if (!pfbid) continue;
        // If we couldn't determine the resharer, fall back to first pfbid
        // (preserves old behavior for posts without a clear actor link).
        if (!resharerSlug) return pfbid;
        const linkSlug = extractSlugFromHref(href);
        if (linkSlug && linkSlug === resharerSlug) return pfbid;
      }
      // pfbid anchors exist but none match the resharer — they belong to
      // the embedded original. Don't use them. Fall through.
    }

    // 2. Group post: explicit numeric id in permalink
    const groupPost = html.match(/\/groups\/[^/]+\/posts\/(\d+)/);
    if (groupPost) return groupPost[1];

    const map = window.__fbsrPfbidMap;
    if (!map || !map.size) return null;

    // 3. Direct video/reel post (uploaded by the actor themselves, not a
    //    reshare). A reshare card links to the same video, so the id counts
    //    only when FB's data says it is a post's own permalink. If the video
    //    was also seen inside a reshare, this card could be either one: skip
    //    it. An <h5> holds an embedded original's actor name.
    if (pfbidAnchors.length === 0 && !article.querySelector('h5')) {
      const mediaLink = article.querySelector(
        'a[href*="/watch/?v="], a[href*="/watch?v="], a[href*="/reel/"]'
      );
      const m = mediaLink && mediaLink.getAttribute('href').match(/[?&]v=(\d+)|\/reel\/(\d+)/);
      const id = m && (m[1] || m[2]);
      if (id && map.has(`video:${id}`) && !map.has(`embedded:${id}`)) return id;
    }

    // 4. Group composite key from /groups/<id>/user/<uid>/ DOM links
    const groupUser = html.match(/\/groups\/(\d+)\/user\/(\d+)\//);
    if (groupUser) {
      const t = map.get(`group:${groupUser[1]}:${groupUser[2]}`);
      if (t) return t;
    }

    // 5. Any long numeric ID in the DOM matched against pfbidMap
    for (const id of new Set(html.match(/\b\d{14,20}\b/g) || [])) {
      const t = map.get(id);
      if (t) return t;
    }

    return null;
  }

  // ── Post containers ──────────────────────────────────────────────────────────

  // The Reels viewer (/reel/<id>) stacks reels vertically. None of them use
  // data-ad-rendering-role; each has a right-hand rail of Like, Comment, Share
  // and More. Labels are translated, so match on ARIA state: More opens a menu,
  // Comment expands a panel.
  const REEL_MORE_BTN = '[role="button"][aria-haspopup="menu"]';
  const REEL_COMMENT_BTN = '[role="button"][aria-expanded]:not([aria-haspopup])';
  const reelUnits = new WeakSet();

  // Returns the smallest ancestor of each [data-video-id] that also holds its
  // rail's Comment and More buttons: one reel, with its video id and its rail.
  function findReelContainers(root) {
    const units = [];
    if (!location.pathname.startsWith('/reel')) return units;
    const videos = root.querySelectorAll ? [...root.querySelectorAll('[data-video-id]')] : [];
    if (root.matches && root.matches('[data-video-id]')) videos.push(root);
    for (const v of videos) {
      let el = v;
      for (let i = 0; i < 20 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        if (!el.querySelector(REEL_MORE_BTN) || !el.querySelector(REEL_COMMENT_BTN)) continue;
        if (el.querySelectorAll('[data-video-id]').length === 1) {
          reelUnits.add(el);
          units.push(el);
        }
        break;
      }
    }
    return units;
  }

  function findPostContainers(root) {
    root = root || document;
    const containers = new Set(findReelContainers(root));
    const isStandalone = /^\/(watch|photo|reel\/)/.test(location.pathname) ||
      /\/videos\/\d+/.test(location.pathname);

    for (const sb of root.querySelectorAll('[data-ad-rendering-role="share_button"]')) {
      // Walk up from the share button to find the smallest ancestor that
      // logically contains ONE post. Three cases:
      //   1. Normal post: an ancestor contains exactly one profile_name.
      //      That's the per-post scope.
      //   2. Multi-share (e.g. "X and Y shared a photo"): the outer container
      //      has multiple profile_names but each share button has its own
      //      inner section with exactly one profile_name. We pick that
      //      inner section so each share button gets its own target.
      //   3. Fallback: the smallest ancestor with a story_message or any
      //      profile_name.
      let el = sb;
      let scoped = null;        // smallest ancestor with exactly 1 profile_name
      let storyAncestor = null; // case 3
      for (let i = 0; i < 15 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        const names = el.querySelectorAll('[data-ad-rendering-role="profile_name"]');
        if (!scoped && names.length === 1) scoped = el;
        if (!storyAncestor && (
          names.length > 0 ||
          el.querySelector('[data-ad-rendering-role="story_message"]') ||
          el.querySelector('[data-ad-preview="message"]')
        )) {
          storyAncestor = el;
        }
        if (scoped && storyAncestor) break;
      }
      const container = scoped || storyAncestor;
      if (container) {
        containers.add(container);
        continue;
      }
      // Standalone-page fallback: use the action-row ancestor
      if (isStandalone) {
        let cur = sb;
        for (let i = 0; i < 6 && cur; i++) {
          cur = cur.parentElement;
          if (!cur) break;
          if (cur.querySelectorAll('[role="button"][aria-label]').length >= 2) {
            containers.add(cur);
            break;
          }
        }
      }
    }
    return [...containers];
  }

  // ── Retry infrastructure ─────────────────────────────────────────────────────

  // State that should be reset on navigation. WeakSets can't be iterated or
  // cleared, so we replace them with fresh ones in resetState().
  let processed = new WeakSet();
  let retryScheduled = new WeakSet();
  let hydrationWatched = new WeakSet();
  // article → target that resolved to 0 shares. Hydration retries keep firing
  // on every DOM mutation, so skip until the article resolves to a new target.
  let zeroTargets = new WeakMap();
  let hydrationTried = new WeakSet();
  let postCounter = 0;

  // Called when the URL changes (SPA navigation). Wipes per-post state and
  // removes any injected links so posts reusing the same DOM article element
  // on the new page get re-processed from scratch — otherwise the stale
  // share count from the previous page sticks around.
  function resetState() {
    processed = new WeakSet();
    retryScheduled = new WeakSet();
    hydrationWatched = new WeakSet();
    zeroTargets = new WeakMap();
    hydrationTried = new WeakSet();
    for (const el of document.querySelectorAll('.fbsr-link-container')) el.remove();
    log('state reset');
  }

  function setupRetry(article, idx) {
    // MutationObserver: re-run processPost on any href hydration. Keep the
    // observer alive until a link is actually injected — that way, if the
    // first hydration produced a wrong target (e.g. the embedded original's
    // pfbid, rejected by slug-matching), we keep watching for the resharer's
    // own pfbid to hydrate later.
    if (!hydrationWatched.has(article)) {
      hydrationWatched.add(article);
      const mo = new MutationObserver(() => {
        // Stop watching once a link is injected
        if (article.querySelector('.fbsr-link-container')) {
          mo.disconnect();
          return;
        }
        let hasOuterPfbid = false;
        for (const a of article.querySelectorAll('a[href*="pfbid"]')) {
          let inBQ = false, p = a.parentElement;
          while (p && p !== article) { if (p.tagName === 'BLOCKQUOTE') { inBQ = true; break; } p = p.parentElement; }
          if (!inBQ) { hasOuterPfbid = true; break; }
        }
        if (!hasOuterPfbid && !/\/groups\/[^/]+\/posts\/\d+/.test(article.outerHTML)) return;
        log(`#${idx}: hydration detected, re-processing`);
        processed.delete(article);
        processPost(article);
      });
      mo.observe(article, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    }

    // IntersectionObserver: retry after a delay when post re-enters viewport
    if (!retryScheduled.has(article)) {
      retryScheduled.add(article);
      const io = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          io.disconnect();
          setTimeout(() => { processed.delete(article); processPost(article); }, 1500);
          break;
        }
      }, { threshold: 0.3 });
      io.observe(article);
    }
  }

  // FB renders the timestamp link as href="?__cft__..." and only swaps in the
  // real permalink (with the pfbid) on hover or focus. Focusing it does the
  // same without showing the date tooltip; setupRetry's observer then picks up
  // the new href. Skipped while anything else has focus so we never pull focus
  // out of a comment box.
  function hydrateTimestamp(article) {
    if (hydrationTried.has(article)) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const ts = article.querySelector('a[href^="?"]');
    if (!ts) return;
    hydrationTried.add(article);
    ts.focus({ preventScroll: true });
    ts.blur();
  }

  // ── processPost ──────────────────────────────────────────────────────────────

  async function processPost(article) {
    if (processed.has(article)) return;
    processed.add(article);

    const target = getFeedbackTarget(article);
    if (target && zeroTargets.get(article) === target) {
      processed.delete(article);
      return;
    }
    const idx = ++postCounter;

    if (!target) {
      log(`#${idx}: no target, will retry on hydration`);
      processed.delete(article);
      setupRetry(article, idx);
      hydrateTimestamp(article);
      scheduleRelaySeed();
      return;
    }

    log(`#${idx}: target = ${String(target).slice(0, 30)}…`);

    // Share count: use cache or fall back to API
    const scMap = window.__fbsrShareCountMap;
    let count = scMap && scMap.get(target);
    if (typeof count !== 'number') {
      let apiFailed = false;
      try {
        const data = await queryTooltip(target);
        if (data && data.errors && !data.data) {
          // API returned errors (rate limit, permission, etc) — fall back
          const code = data.errors[0] && data.errors[0].code;
          warn(`#${idx}: API error (code=${code}), trying inline JSON`);
          apiFailed = true;
        } else {
          count = data && data.data && data.data.feedback &&
            data.data.feedback.reshares && data.data.feedback.reshares.count;
          if (scMap && typeof count === 'number') scMap.set(target, count);
        }
      } catch (e) {
        err(`#${idx}: tooltip query failed, trying inline JSON`, e);
        apiFailed = true;
      }
      if (apiFailed) {
        // Read share count from page's inline JSON (server-rendered).
        // Tooltip + modal will still fail while rate-limited, but at least
        // the link appears with the right count and is clickable.
        const inlineCount = readInlineShareCount(target);
        if (typeof inlineCount === 'number' && inlineCount > 0) {
          log(`#${idx}: got count ${inlineCount} from inline JSON`);
          count = inlineCount;
        } else {
          // No fallback available — retry later
          processed.delete(article);
          setupRetry(article, idx);
          return;
        }
      }
    }

    if (!count || count <= 0) {
      log(`#${idx}: ${count} shares, skipping`);
      // The target might have been wrong (e.g. resolved via a stale map entry
      // before the post's real pfbid hydrated). Keep watching for hydration
      // so a later mutation can re-process with a better target.
      zeroTargets.set(article, target);
      processed.delete(article);
      setupRetry(article, idx);
      return;
    }

    injectLink(article, target, count, idx);
  }

  // ── injectLink ───────────────────────────────────────────────────────────────

  function injectLink(article, target, count, idx) {
    if (article.querySelector('.fbsr-link-container')) return;

    log(`#${idx}: injecting "${count} share${count !== 1 ? 's' : ''}"`);

    const wrap = document.createElement('div');
    wrap.className = 'fbsr-link-container';

    const link = document.createElement('a');
    link.className = 'fbsr-link';
    link.href = '#';
    link.textContent = count === 1 ? '1 share' : `${count} shares`;

    // In the Reels rail the link matches its neighbours: an icon with the
    // count under it, abbreviated the way FB does (1K, 2.5M)
    if (reelUnits.has(article)) {
      link.setAttribute('aria-label', `See who shared this reel (${link.textContent})`);
      link.textContent = '';
      const icon = makeSvgIcon('friends');
      icon.setAttribute('width', '24');
      icon.setAttribute('height', '24');
      const num = document.createElement('span');
      num.className = 'fbsr-reel-count';
      num.textContent = formatCount(count);
      link.append(icon, num);
    }

    // ── Tooltip ──────────────────────────────────────────────────────────────
    let tooltipEl = null;
    let tooltipData = null;
    let tooltipFetchDone = false;

    async function loadTooltipData() {
      if (tooltipFetchDone) return;
      tooltipFetchDone = true;
      try {
        const data = await queryTooltip(target);
        tooltipData = data && data.data && data.data.feedback &&
          data.data.feedback.legacy_resharers || [];
      } catch (e) {
        tooltipData = [];
      }
      if (tooltipEl) {
        renderTooltip(tooltipEl, tooltipData, count);
        positionTooltip(tooltipEl, link);
      }
    }

    function renderTooltip(el, resharers, total) {
      el.innerHTML = '';
      if (!resharers || !resharers.length) {
        const s = document.createElement('span');
        s.className = 'fbsr-tooltip-loading';
        s.textContent = total > 0 ? 'No visible sharers' : 'No shares';
        el.appendChild(s);
        return;
      }
      for (const r of resharers) {
        const n = document.createElement('span');
        n.className = 'fbsr-tooltip-name';
        n.textContent = r.name;
        el.appendChild(n);
      }
      if (resharers.length < total) {
        const more = document.createElement('span');
        more.className = 'fbsr-tooltip-name';
        more.style.color = '#65676b';
        more.textContent = `and ${total - resharers.length} more`;
        el.appendChild(more);
      }
    }

    function showTooltip() {
      if (tooltipEl) return;
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'fbsr-tooltip';
      if (tooltipData) {
        renderTooltip(tooltipEl, tooltipData, count);
      } else {
        const s = document.createElement('span');
        s.className = 'fbsr-tooltip-loading';
        s.textContent = 'Loading…';
        tooltipEl.appendChild(s);
        loadTooltipData();
      }
      document.body.appendChild(tooltipEl);
      positionTooltip(tooltipEl, link);
      attachTooltipDismiss();
    }

    function hideTooltip() {
      if (!tooltipEl) return;
      try { tooltipEl.__cleanup && tooltipEl.__cleanup(); } catch (e) { /* ignore */ }
      tooltipEl.remove();
      tooltipEl = null;
    }

    function positionTooltip(el, anchor) {
      const r = anchor.getBoundingClientRect();
      let top = window.scrollY + r.bottom + 6;
      // Open upward when the link sits too low, as in the Reels rail
      const elH = el.offsetHeight;
      if (r.bottom + 6 + elH > window.innerHeight - 8 && r.top - 6 - elH > 8) {
        top = window.scrollY + r.top - 6 - elH;
      }
      let left = window.scrollX + r.left;
      const elW = el.offsetWidth || 260;
      if (left + elW > window.scrollX + window.innerWidth - 8) {
        left = window.scrollX + window.innerWidth - elW - 8;
      }
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
    }

    function attachTooltipDismiss() {
      const onOutsideClick = (e) => {
        if (!tooltipEl || tooltipEl.contains(e.target) || link.contains(e.target)) return;
        hideTooltip();
      };
      const onEsc = (e) => { if (e.key === 'Escape') hideTooltip(); };
      const onScroll = () => hideTooltip();
      // Watchdog: dismiss if FB modal covers our link
      const watchdog = setInterval(() => {
        if (!tooltipEl) { clearInterval(watchdog); return; }
        const r = link.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) { hideTooltip(); return; }
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (el && !link.contains(el) && !el.contains(link)) hideTooltip();
      }, 500);
      document.addEventListener('click', onOutsideClick, true);
      document.addEventListener('keydown', onEsc, true);
      window.addEventListener('scroll', onScroll, { passive: true });
      tooltipEl.__cleanup = () => {
        clearInterval(watchdog);
        document.removeEventListener('click', onOutsideClick, true);
        document.removeEventListener('keydown', onEsc, true);
        window.removeEventListener('scroll', onScroll);
      };
    }

    // Cancel pending show if user clicks something before mouseenter resolves
    link.addEventListener('mouseenter', () => {
      if (window.__FBSR_NO_PREVIEW) return;
      const cancelOnClick = () => { document.removeEventListener('click', cancelOnClick, true); };
      document.addEventListener('click', cancelOnClick, true);
      showTooltip();
    });
    link.addEventListener('mouseleave', hideTooltip);
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideTooltip();
      openModal(target, count);
    });

    wrap.appendChild(link);
    placeLink(article, wrap, idx);
  }

  // ── placeLink ────────────────────────────────────────────────────────────────

  function placeLink(article, wrap, idx) {
    if (reelUnits.has(article)) {
      // Put the link right above More, which sits under Share. The rail is the
      // nearest ancestor of More that also holds Comment.
      let item = article.querySelector(REEL_MORE_BTN);
      while (item && item.parentElement && !item.parentElement.querySelector(REEL_COMMENT_BTN)) {
        item = item.parentElement;
      }
      if (item) {
        wrap.classList.add('fbsr-reel');
        item.before(wrap);
        return;
      }
    }

    const shareBtn = article.querySelector('[data-ad-rendering-role="share_button"]');
    if (!shareBtn) { article.appendChild(wrap); return; }

    // Walk up from the share button. The action row is the nearest ancestor
    // that has display:flex AND contains both the comment button and the
    // share button. We use data-ad-rendering-role attributes (stable) rather
    // than aria-label (varies by post state and FB rev).
    let row = shareBtn;
    for (let i = 0; i < 10 && row; i++) {
      row = row.parentElement;
      if (!row || row === article) break;
      const hasComment = !!row.querySelector('[data-ad-rendering-role="comment_button"]');
      const hasShare = !!row.querySelector('[data-ad-rendering-role="share_button"]');
      const hasEditable = !!row.querySelector('[contenteditable="true"]');
      const display = getComputedStyle(row).display;
      if (hasComment && hasShare && !hasEditable && display === 'flex') {
        row.appendChild(wrap);
        return;
      }
    }
    warn(`#${idx}: could not find action row, appending to article`);
    article.appendChild(wrap);
  }

  // ── Modal ────────────────────────────────────────────────────────────────────

  function openModal(target, shareCount) {
    const backdrop = document.createElement('div');
    backdrop.className = 'fbsr-modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'fbsr-modal';

    const header = document.createElement('div');
    header.className = 'fbsr-modal-header';
    const title = document.createElement('span');
    title.className = 'fbsr-modal-title';
    title.textContent = 'People who shared this';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'fbsr-modal-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close');
    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'fbsr-modal-body';
    const initStatus = document.createElement('div');
    initStatus.className = 'fbsr-modal-status';
    initStatus.textContent = 'Loading…';
    body.appendChild(initStatus);

    modal.appendChild(header);
    modal.appendChild(body);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Scroll lock
    const scrollY = window.scrollY;
    const prevStyle = {
      position: document.body.style.position, top: document.body.style.top,
      left: document.body.style.left, right: document.body.style.right, width: document.body.style.width,
    };
    Object.assign(document.body.style, { position: 'fixed', top: `-${scrollY}px`, left: '0', right: '0', width: '100%' });

    // Stops prefetching: a detached body reads as scrolled to the bottom
    let closed = false;
    function close() {
      closed = true;
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      Object.assign(document.body.style, prevStyle);
      window.scrollTo(0, scrollY);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
    document.addEventListener('keydown', onKey);

    // Pagination state
    const rendered = new Set();
    let nextCursor = null;
    let feedbackBase64Id = null;
    let firstPageLoaded = false;
    let hasMore = true;
    let loading = false;
    let totalRendered = 0;
    let pagesLoaded = 0;
    let sentinel = null;
    let io = null;

    // FB asks for 10 sharers per page but returns only the ones this viewer
    // may see, often 1 or 2. Waiting for the user to hit the bottom before
    // each fetch made big posts crawl, so we prefetch while the bottom is
    // within this many pixels.
    const PREFETCH_PX = 800;
    const nearBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight < PREFETCH_PX;

    function showStatus(text) {
      const s = document.createElement('div');
      s.className = 'fbsr-modal-status';
      s.textContent = text;
      body.appendChild(s);
      return s;
    }

    function renderEdges(edges) {
      for (const edge of (edges || [])) {
        const id = edge && edge.node && edge.node.id;
        if (id && rendered.has(id)) continue;
        if (id) rendered.add(id);
        const card = buildSharerCard(edge);
        if (card) { body.appendChild(card); totalRendered++; }
      }
    }

    async function loadMore() {
      if (closed) return;
      if (loading || !hasMore) {
        log(`modal loadMore: skip (loading=${loading}, hasMore=${hasMore})`);
        return;
      }
      loading = true;
      const loadingEl = sentinel ? null : showStatus('Loading sharers…');
      try {
        const prevCursor = nextCursor;
        let reshares;
        if (!firstPageLoaded) {
          const data = await queryDialog(target);
          feedbackBase64Id = data && data.data && data.data.feedback && data.data.feedback.id || null;
          reshares = data && data.data && data.data.feedback && data.data.feedback.reshares;
          firstPageLoaded = true;
        } else {
          if (!feedbackBase64Id || !nextCursor) {
            log(`modal loadMore: missing id/cursor (id=${!!feedbackBase64Id}, cursor=${!!nextCursor})`);
            hasMore = false;
          } else {
            const data = await queryPagination(feedbackBase64Id, nextCursor);
            reshares = (data && data.data && data.data.node && data.data.node.reshares) ||
              (data && data.data && data.data.feedback && data.data.feedback.reshares);
            if (!reshares) {
              log('modal loadMore: pagination response has no reshares', JSON.stringify(data?.data || {}).slice(0, 200));
            }
          }
        }

        pagesLoaded++;
        const edges = reshares && reshares.edges || [];
        const pageInfo = reshares && (reshares.page_info || reshares.pageInfo) || {};
        nextCursor = pageInfo.end_cursor || pageInfo.endCursor || null;
        const advanced = nextCursor && nextCursor !== prevCursor;
        const reportedHN = pageInfo.has_next_page !== undefined ? pageInfo.has_next_page : pageInfo.hasNextPage;
        hasMore = edges.length > 0 && !!advanced && reportedHN !== false;
        log(`modal loadMore: edges=${edges.length} advanced=${!!advanced} reportedHN=${reportedHN} hasMore=${hasMore} totalRendered=${totalRendered + edges.length}`);

        if (loadingEl) loadingEl.remove();
        if (sentinel) { sentinel.remove(); sentinel = null; }
        renderEdges(edges);

        if (totalRendered === 0 && !hasMore) {
          showStatus(shareCount > 0 ? 'No visible sharers (some may be private).' : 'No one has shared this post.');
          return;
        }
        if (totalRendered < shareCount && !hasMore) {
          const hidden = shareCount - totalRendered;
          showStatus(`${hidden} sharer${hidden === 1 ? '' : 's'} hidden by privacy settings.`);
          return;
        }
        if (hasMore) {
          // Each page covers about 10 shares, visible or not
          const checked = Math.min(pagesLoaded * 10, shareCount);
          sentinel = showStatus(`Loading more… (checked about ${checked} of ${shareCount} shares)`);
          // Recreate IO each time to avoid any quirks with re-observing after
          // the previous sentinel was removed from DOM.
          if (io) io.disconnect();
          io = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) {
              log('modal: sentinel intersecting, calling loadMore');
              loadMore();
            }
          }, { root: body, rootMargin: `0px 0px ${PREFETCH_PX}px 0px`, threshold: 0 });
          io.observe(sentinel);
          // The IntersectionObserver doesn't reliably re-fire for each new
          // sentinel, so keep fetching here while the bottom is still close.
          if (nearBottom()) setTimeout(loadMore, 100);
        }
      } catch (e) {
        err('modal load failed', e);
        if (loadingEl) loadingEl.remove();
        if (sentinel) { sentinel.remove(); sentinel = null; }
        showStatus('Failed to load sharers.');
      } finally {
        loading = false;
      }
    }

    // Scroll-based fallback: IntersectionObserver can be unreliable when
    // sentinels are rapidly created/removed.
    body.addEventListener('scroll', () => {
      if (!hasMore || loading) return;
      if (nearBottom()) {
        log('modal: scroll near bottom, calling loadMore');
        loadMore();
      }
    }, { passive: true });

    // Disconnect IntersectionObserver when modal closes
    const origRemove = backdrop.remove.bind(backdrop);
    backdrop.remove = () => { if (io) { io.disconnect(); io = null; } origRemove(); };

    body.innerHTML = '';
    loadMore();
  }

  // ── Sharer card ──────────────────────────────────────────────────────────────

  // Renders a FB message text with entity ranges (mentions, links) as actual
  // anchor elements. Ranges have { offset, length, entity: { url, __typename } }.
  function renderTextWithEntities(container, text, ranges) {
    if (!ranges || ranges.length === 0) {
      container.textContent = text;
      return;
    }
    // Sort by offset to process left to right
    const sorted = [...ranges].sort((a, b) => a.offset - b.offset);
    let cursor = 0;
    for (const range of sorted) {
      const { offset, length, entity } = range;
      if (!entity || !entity.url) continue;
      // Plain text before this range
      if (offset > cursor) {
        container.appendChild(document.createTextNode(text.slice(cursor, offset)));
      }
      // The linked entity span
      const mention = text.slice(offset, offset + length);
      const a = document.createElement('a');
      a.href = entity.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = mention;
      a.className = 'fbsr-mention';
      container.appendChild(a);
      cursor = offset + length;
    }
    // Remaining plain text
    if (cursor < text.length) {
      container.appendChild(document.createTextNode(text.slice(cursor)));
    }
  }

  function buildSharerCard(edge) {
    const node = edge.node;
    const shareStory = node && node.comet_sections && node.comet_sections.context_layout && node.comet_sections.context_layout.story;
    if (!shareStory) { warn('buildSharerCard: missing context_layout.story'); return null; }
    const actor = shareStory.comet_sections && shareStory.comet_sections.actor_photo &&
      shareStory.comet_sections.actor_photo.story && shareStory.comet_sections.actor_photo.story.actors &&
      shareStory.comet_sections.actor_photo.story.actors[0];
    if (!actor) { warn('buildSharerCard: missing actor'); return null; }

    let creationTime = null, timestampHref = null, privacyDesc = null, privacyIconName = null;
    for (const m of (shareStory.comet_sections && shareStory.comet_sections.metadata || [])) {
      // FB has shipped both Longer- and MinimizedTimestampStrategy here
      if (/TimestampStrategy$/.test(m.__typename) && m.story && m.story.creation_time) {
        creationTime = m.story.creation_time;
        timestampHref = m.story.url || null;
      } else if (m.__typename === 'CometFeedStoryAudienceStrategy' && m.story && m.story.privacy_scope) {
        privacyDesc = m.story.privacy_scope.description;
        privacyIconName = m.story.privacy_scope.icon_image && m.story.privacy_scope.icon_image.name;
      }
    }

    const captionMsg = node.comet_sections && node.comet_sections.content && node.comet_sections.content.story &&
      node.comet_sections.content.story.comet_sections && node.comet_sections.content.story.comet_sections.message &&
      node.comet_sections.content.story.comet_sections.message.story &&
      node.comet_sections.content.story.comet_sections.message.story.message;
    const captionText = captionMsg && captionMsg.text;
    const captionRanges = (captionMsg && captionMsg.ranges) || [];
    const hasAttachment = !!(node.attachments && node.attachments.length ||
      node.comet_sections && node.comet_sections.content && node.comet_sections.content.story &&
      node.comet_sections.content.story.attachments && node.comet_sections.content.story.attachments.length ||
      node.attached_story);
    const profileHref = actor.profile_url || actor.url || '#';
    const postHref = node.permalink_url || timestampHref || '#';

    const card = document.createElement('div');
    card.className = 'fbsr-sharer-card';

    const cardHeader = document.createElement('div');
    cardHeader.className = 'fbsr-sharer-header';

    const avatarLink = document.createElement('a');
    avatarLink.href = profileHref; avatarLink.target = '_blank'; avatarLink.rel = 'noopener noreferrer';
    avatarLink.className = 'fbsr-sharer-avatar-link';
    const img = document.createElement('img');
    img.className = 'fbsr-sharer-avatar';
    img.src = actor.profile_picture && actor.profile_picture.uri || '';
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    avatarLink.appendChild(img);

    const info = document.createElement('div');
    info.className = 'fbsr-sharer-info';

    const nameLink = document.createElement('a');
    nameLink.className = 'fbsr-sharer-name'; nameLink.href = profileHref;
    nameLink.target = '_blank'; nameLink.rel = 'noopener noreferrer';
    nameLink.textContent = actor.name;

    // Title trail (e.g. "shared a memory.")
    const titleText = shareStory.comet_sections && shareStory.comet_sections.title &&
      shareStory.comet_sections.title.story && shareStory.comet_sections.title.story.title &&
      shareStory.comet_sections.title.story.title.text;
    if (titleText && titleText.indexOf(actor.name) === 0) {
      const trailing = titleText.slice(actor.name.length).trim();
      if (trailing) {
        const trail = document.createElement('span');
        trail.className = 'fbsr-sharer-title-trail';
        trail.textContent = ' ' + trailing;
        nameLink.appendChild(trail);
      }
    }
    info.appendChild(nameLink);

    const metaRow = document.createElement('div');
    metaRow.className = 'fbsr-sharer-meta';
    if (creationTime) {
      const ts = document.createElement('a');
      ts.className = 'fbsr-sharer-timestamp'; ts.href = postHref;
      ts.target = '_blank'; ts.rel = 'noopener noreferrer';
      ts.textContent = formatRelativeTime(creationTime);
      ts.title = new Date(creationTime * 1000).toLocaleString();
      metaRow.appendChild(ts);
    }
    if (privacyIconName || privacyDesc) {
      if (creationTime) { const dot = document.createElement('span'); dot.textContent = ' · '; metaRow.appendChild(dot); }
      const pIcon = document.createElement('span');
      pIcon.className = 'fbsr-sharer-privacy'; pIcon.title = privacyDesc || '';
      pIcon.appendChild(privacyGlyph(privacyIconName));
      metaRow.appendChild(pIcon);
    }
    if (metaRow.childNodes.length) info.appendChild(metaRow);

    if (captionText) {
      const caption = document.createElement('div');
      caption.className = 'fbsr-sharer-caption';
      renderTextWithEntities(caption, captionText, captionRanges);
      info.appendChild(caption);
    }

    cardHeader.appendChild(avatarLink);
    cardHeader.appendChild(info);
    card.appendChild(cardHeader);

    // Show Attachment → original post (above engagement stats)
    const attachedStory = (node && node.attached_story) ||
      (node && node.comet_sections && node.comet_sections.content &&
        node.comet_sections.content.story && node.comet_sections.content.story.attached_story);
    const originalHref = attachedStory && (attachedStory.permalink_url || attachedStory.url);
    if (hasAttachment && originalHref) {
      const btn = document.createElement('a');
      btn.className = 'fbsr-sharer-attachment-btn'; btn.href = originalHref;
      btn.target = '_blank'; btn.rel = 'noopener noreferrer'; btn.textContent = 'Show Attachment';
      card.appendChild(btn);
    }

    // Engagement row: reactions, comments, and shares ON THE RESHARE itself.
    // These numbers tell you how the reshare did, separately from the original.
    const ufiFeedback =
      node && node.comet_sections && node.comet_sections.feedback &&
      node.comet_sections.feedback.story &&
      node.comet_sections.feedback.story.story_ufi_container &&
      node.comet_sections.feedback.story.story_ufi_container.story &&
      node.comet_sections.feedback.story.story_ufi_container.story.feedback_context &&
      node.comet_sections.feedback.story.story_ufi_container.story.feedback_context.feedback_target_with_context;
    if (ufiFeedback) {
      const renderer = ufiFeedback.comet_ufi_summary_and_actions_renderer &&
        ufiFeedback.comet_ufi_summary_and_actions_renderer.feedback;
      // Pull reaction_count and share_count from the action renderers
      let reactionCount = null;
      let shareCount = null;
      for (const r of ((renderer && renderer.adaptive_ufi_action_renderers) || [])) {
        const f = r && r.feedback;
        if (!f) continue;
        if (f.reaction_count && typeof f.reaction_count.count === 'number') reactionCount = f.reaction_count.count;
        if (f.share_count && typeof f.share_count.count === 'number') shareCount = f.share_count.count;
      }
      // Top reaction icons (unicode emojis picked by reaction id)
      const topReactions = (renderer && renderer.top_reactions && renderer.top_reactions.edges) || [];
      const topReactionIds = topReactions.slice(0, 3).map(e => e && e.node && e.node.id).filter(Boolean);

      const commentCount =
        ufiFeedback.comment_list_renderer &&
        ufiFeedback.comment_list_renderer.feedback &&
        ufiFeedback.comment_list_renderer.feedback.comment_rendering_instance_for_feed_location &&
        ufiFeedback.comment_list_renderer.feedback.comment_rendering_instance_for_feed_location.comments &&
        ufiFeedback.comment_list_renderer.feedback.comment_rendering_instance_for_feed_location.comments.total_count;

      const hasAny = reactionCount || commentCount || shareCount;
      if (hasAny) {
        const row = document.createElement('div');
        row.className = 'fbsr-sharer-engagement';
        if (reactionCount) {
          const span = document.createElement('span');
          span.className = 'fbsr-sharer-stat';
          // Stack reaction icons (up to 3)
          const iconWrap = document.createElement('span');
          iconWrap.className = 'fbsr-reaction-icons';
          if (topReactionIds.length) {
            topReactionIds.forEach(id => iconWrap.appendChild(makeReactionIcon(id)));
          } else {
            iconWrap.appendChild(makeReactionIcon());
          }
          span.appendChild(iconWrap);
          const countTxt = document.createTextNode(' ' + formatCount(reactionCount));
          span.appendChild(countTxt);
          row.appendChild(span);
        }
        if (commentCount) {
          const span = document.createElement('span');
          span.className = 'fbsr-sharer-stat';
          span.appendChild(makeSvgIcon('comment'));
          span.appendChild(document.createTextNode(' ' + formatCount(commentCount)));
          row.appendChild(span);
        }
        if (shareCount) {
          const span = document.createElement('span');
          span.className = 'fbsr-sharer-stat';
          span.appendChild(makeSvgIcon('reshare'));
          span.appendChild(document.createTextNode(' ' + formatCount(shareCount)));
          row.appendChild(span);
        }
        card.appendChild(row);
      }
    }

    return card;
  }

  // Format a number compactly: 1234 → "1.2K", 95 → "95"
  function formatCount(n) {
    if (n < 1000) return String(n);
    if (n < 1000000) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'K';
    return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  }

  // Returns an inline SVG element for a given icon type.
  // All icons are 16×16, filled with currentColor so they inherit text color.
  function makeSvgIcon(type) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.display = 'inline-block';
    svg.style.verticalAlign = 'middle';
    svg.style.flexShrink = '0';

    // All paths are on a 24×24 grid (Heroicons outline set, MIT license)
    const icons = {
      public: {
        vb: '0 0 24 24', w: 13, h: 13,
        d: 'M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253M3.157 7.582A8.959 8.959 0 0 0 3 12c0 .778.099 1.533.284 2.253m0 0a11.933 11.933 0 0 0 2.63 4.38M3.284 14.253a11.933 11.933 0 0 0 2.63 4.38m0 0A9.003 9.003 0 0 0 12 21m-6.086-2.367a9.003 9.003 0 0 0 6.086 2.367m9.716-8.747A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918',
        stroke: true,
      },
      friends: {
        vb: '0 0 24 24', w: 13, h: 13,
        d: 'M15 19.128a9.38 9.38 0 0 0 2.625.372 9.337 9.337 0 0 0 4.121-.952 4.125 4.125 0 0 0-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 0 1 8.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0 1 11.964-3.07M12 6.375a3.375 3.375 0 1 1-6.75 0 3.375 3.375 0 0 1 6.75 0Zm8.25 2.25a2.625 2.625 0 1 1-5.25 0 2.625 2.625 0 0 1 5.25 0Z',
        stroke: true,
      },
      lock: {
        vb: '0 0 24 24', w: 12, h: 12,
        d: 'M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z',
        stroke: true,
      },
      comment: {
        vb: '0 0 24 24', w: 13, h: 13,
        d: 'M8.625 12a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H8.25m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H12m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 0 1-2.555-.337A5.972 5.972 0 0 1 5.41 20.97a5.969 5.969 0 0 1-.474-.065 4.48 4.48 0 0 0 .978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25Z',
        stroke: true,
      },
      reshare: {
        vb: '0 0 24 24', w: 13, h: 13,
        d: 'M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5',
        stroke: true,
      },
    };

    const icon = icons[type] || icons.comment;
    svg.setAttribute('viewBox', icon.vb);
    svg.setAttribute('width', icon.w);
    svg.setAttribute('height', icon.h);
    svg.setAttribute('fill', icon.stroke ? 'none' : 'currentColor');
    if (icon.stroke) {
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.5');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }

    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', icon.d);
    svg.appendChild(path);
    return svg;
  }

  // Returns a colored circle for FB reaction types.
  // Uses a div with background color + a letter abbreviation for simplicity
  // and guaranteed cross-platform consistency.
  // Keyed by FB's reaction id because its names are translated. Unknown ids
  // show as Like.
  function makeReactionIcon(reactionId) {
    const like = { bg: '#1877f2', label: '👍' };
    const configs = {
      '1635855486666999': like,
      '1678524932434102': { bg: '#f33e58', label: '❤' },
      '613557422527858': { bg: '#f7b125', label: '🤗' },
      '115940658764963': { bg: '#f7b125', label: '😂' },
      '478547315650144': { bg: '#f7b125', label: '😮' },
      '908563459236466': { bg: '#f7b125', label: '😢' },
      '444813342392137': { bg: '#e9710f', label: '😡' },
    };
    const cfg = configs[reactionId] || like;

    const el = document.createElement('span');
    el.style.cssText = `
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: ${cfg.bg};
      font-size: 11px;
      line-height: 1;
      flex-shrink: 0;
      border: 1.5px solid var(--card-background, #fff);
    `;
    el.textContent = cfg.label;
    return el;
  }

  function privacyGlyph(name) {
    switch (name) {
      case 'globe': case 'everyone': case 'public': return makeSvgIcon('public');
      case 'friends': return makeSvgIcon('friends');
      case 'only_me': case 'lock': return makeSvgIcon('lock');
      case 'custom': return makeSvgIcon('custom');
      default: return makeSvgIcon('public');
    }
  }

  function formatRelativeTime(unix) {
    const diff = Date.now() / 1000 - unix;
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d`;
    return new Date(unix * 1000).toLocaleDateString();
  }

  // ── Inline-script seeding ────────────────────────────────────────────────────
  // FB server-renders the first batch of posts as inline JSON. We parse them
  // here so the pfbidMap is populated before the user interacts with anything.

  function seedFromInlineScripts() {
    if (window.__FBSR_DISABLE_SEEDING || typeof window.__fbsrIndexObject !== 'function') return;
    let added = 0;
    for (const s of document.querySelectorAll('script:not([src])')) {
      const txt = s.textContent;
      if (!txt || txt.length < 1000) continue;
      if (txt.indexOf('post_id') === -1) continue;
      if (txt.indexOf('pfbid') === -1 && txt.indexOf('permalink_url') === -1) continue;
      try { added += window.__fbsrIndexObject(JSON.parse(txt)); } catch (e) { /* not JSON, skip */ }
    }
    if (added) log(`seeded ${added} entries from inline scripts`);
  }

  // Some of the first posts reach the page through neither an inline script nor
  // a response we intercept, but FB's Relay store holds every loaded story.
  // Its module name is FB-internal; if it goes away, the other two sources
  // still work.
  function getRelayRecords() {
    try {
      const mod = window.require('CometRelayEnvironment');
      const env = mod.getStore ? mod : mod.default;
      return env.getStore().getSource();
    } catch (e) {
      return null;
    }
  }

  function seedFromRelayStore() {
    if (window.__FBSR_DISABLE_SEEDING || typeof window.__fbsrIndexObject !== 'function') return;
    const records = getRelayRecords();
    if (!records) return;

    const stories = [];
    const attachedIds = new Set();
    for (const id of records.getRecordIDs()) {
      const rec = records.get(id);
      if (!rec || rec.__typename !== 'Story') continue;
      if (rec.attached_story) attachedIds.add(rec.attached_story.__ref);
      // Only top-level stories were fetched with an attached_story field, null
      // or not. The rest are originals nested in a reshare's attachment.
      if (rec.post_id && rec.attached_story !== undefined) stories.push(rec);
    }

    // Rebuild the shape a GraphQL response has, which is what the indexer reads
    const toStory = (rec) => ({
      __typename: 'Story',
      post_id: rec.post_id,
      wwwURL: rec['url(site:"www")'],
      permalink_url: rec.url,
      actors: ((rec.actors && rec.actors.__refs) || []).map((id) => ({ id })),
    });
    const added = window.__fbsrIndexObject(stories
      .filter((rec) => !attachedIds.has(rec.__id))
      .map((rec) => {
        const attached = rec.attached_story && records.get(rec.attached_story.__ref);
        return { ...toStory(rec), attached_story: attached ? toStory(attached) : null };
      }));
    if (added) log(`seeded ${added} entries from the Relay store`);
  }

  // Unresolved posts are re-checked on every DOM change, so limit how often
  // they can trigger a walk over the store
  let relaySeedTimer = null;
  function scheduleRelaySeed() {
    if (relaySeedTimer) return;
    relaySeedTimer = setTimeout(() => { relaySeedTimer = null; seedFromRelayStore(); }, 2000);
  }

  // ── Scan & observe ───────────────────────────────────────────────────────────

  function scanPosts() {
    findPostContainers().forEach(processPost);
  }

  let mapRescanTimer = null;
  window.__fbsrOnMapUpdate = () => {
    if (mapRescanTimer) return;
    mapRescanTimer = setTimeout(() => { mapRescanTimer = null; scanPosts(); }, 250);
  };

  const observer = new MutationObserver((mutations) => {
    const containers = new Set();
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        findPostContainers(node).forEach(c => containers.add(c));
        if (node.querySelector && node.querySelector('[data-ad-rendering-role="share_button"]')) {
          findPostContainers(node.parentElement || node).forEach(c => containers.add(c));
        }
      }
    }
    if (mutations.length > 0) {
      findPostContainers().forEach(c => { if (!processed.has(c)) containers.add(c); });
    }
    containers.forEach(processPost);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // SPA navigation
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      log('navigation:', lastUrl, '→', location.href);
      lastUrl = location.href;
      // Wipe per-post state and remove stale links so the new page starts
      // clean. Without this, share counts from the previous page persist on
      // recycled article elements.
      resetState();
      setTimeout(seedFromInlineScripts, 600);
      setTimeout(scanPosts, 500);
    }
  }, 1000);

  // Initial seed + scan
  setTimeout(seedFromInlineScripts, 100);
  setTimeout(seedFromInlineScripts, 2000);
  setTimeout(scanPosts, 1500);

  log('ready');
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
const fbsrDomReady = document.readyState === 'loading'
  ? new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
  : Promise.resolve();

Promise.all([fbsrDomReady, window.__fbsrSettingsReady]).then(() => {
  if (window.__FBSR_OFF) {
    console.log('[FBSR] turned off in the extension popup');
    return;
  }
  fbsrMain();
});