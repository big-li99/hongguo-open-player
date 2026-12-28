// SPDX-License-Identifier: GPL-3.0-only
const { createApp, ref, computed, onMounted, onUnmounted, nextTick, watch } = Vue;

// 摸鱼小窗模式：Electron 迷你窗口通过 ?mini=1 复用同一套播放内核与 Vue 逻辑。
const bootSearch = typeof location !== 'undefined' && location && location.search ? String(location.search) : '';
const isMiniMode = /(?:^|[?&])mini=1(?:&|$)/.test(bootSearch);
function readBootParam(name) {
  const match = new RegExp('[?&]' + name + '=([^&]*)').exec(bootSearch);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1].replace(/\+/g, ' '));
  } catch (_) {
    return match[1];
  }
}

// 自动识别 macOS / Windows / Linux 宿主平台并注入 root class
const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.userAgentData && navigator.userAgentData.platform === 'macOS');
const isWindows = !isMac && /Windows/i.test(navigator.userAgent);
const isDesktop = /Electron\//.test(navigator.userAgent);
document.documentElement.classList.add(isDesktop ? (isMac ? 'platform-mac' : isWindows ? 'platform-win' : 'platform-linux') : 'platform-browser');
if (isMiniMode) document.documentElement.classList.add('mini-window');

const app = createApp({
  setup() {
    // 视图模式与导航状态
    const viewMode = ref('catalog'); // 'catalog' | 'theater'
    const currentTab = ref('recommend'); // 'recommend' | 'hot-drama' | 'actors' | 'real-drama' | 'comic-drama' | 'ai-drama' | 'history' | 'favorites' | 'search'
    let previousTab = 'recommend';
    const sidebarCollapsed = ref(readLocalPreference('hongguo.ui.navCollapsed', '0') === '1');
    const searchKeyword = ref('');
    const activeSearchQuery = ref('');
    const searchInputEl = ref(null);
    const mainScrollEl = ref(null);
    const loadMoreSentinel = ref(null);
    const episodeGridEl = ref(null);
    const showBackToTop = ref(false);
    const searchHistory = ref([]);
    const showSearchHistory = ref(false);
    let searchHistoryRevision = 0;
    let searchHistoryQueue = Promise.resolve();
    const hotTags = ref(['离婚', '战神', '重生', '逆袭', '神医', '千金', '豪门', '甜宠']);

    const TAB_TITLES = {
      recommend: '精选推荐',
      'hot-drama': '热门榜单',
      actors: '剧星榜',
      'real-drama': '真人短剧',
      'comic-drama': '精品漫剧',
      'ai-drama': 'AI 短剧',
      history: '观影历史',
      favorites: '我的收藏',
      search: '搜索结果'
    };
    const currentTabTitle = computed(() => TAB_TITLES[currentTab.value] || '');

    function toggleNavSidebar() {
      sidebarCollapsed.value = !sidebarCollapsed.value;
      writeLocalPreference('hongguo.ui.navCollapsed', sidebarCollapsed.value ? '1' : '0');
    }

    // 目录与短剧列表
    const currentDramas = ref([]);
    const currentPage = ref(1);
    const loadingCatalog = ref(false);
    const loadingMoreCatalog = ref(false);
    const catalogError = ref(null);
    const catalogMoreError = ref('');
    const hasMore = ref(false);
    let catalogRequest = 0;
    let submittedKeyword = '';

    // 推荐页「继续观看」横滑栏 & 卡片快捷收藏集合
    const continueWatchingList = ref([]);
    const favoriteIds = ref(new Set());

    // 官方推荐流状态
    const recommendCursor = ref('');
    const recommendMode = ref('auto'); // 'auto' | 'anonymous'
    const loadingMoreRecommend = ref(false);
    const recommendMoreError = ref('');
    const recommendCanFallbackAnonymous = ref(false);
    const recommendMeta = ref({
      personalized: false,
      fallback_reason: '',
      need_relogin: false,
      notice: '',
      user: null,
    });

    // 剧星榜（演员排行榜）状态
    const actors = ref([]);
    const actorPage = ref(1);
    const actorGender = ref('all'); // 'all' | 'male' | 'female'
    const actorHasMore = ref(false);
    const actorRankDate = ref('');
    const loadingActors = ref(false);
    const loadingMoreActors = ref(false);
    const actorError = ref('');
    const actorMoreError = ref('');
    const activeActor = ref(null);
    const activeActorDetail = ref(null);
    const actorWorks = ref([]);
    const actorWorksOffset = ref(0);
    const actorWorksTotal = ref(0);
    const actorWorksHasMore = ref(false);
    const loadingActorWorks = ref(false);
    const loadingMoreWorks = ref(false);
    const actorWorksError = ref('');
    let currentActorRequestId = 0;
    let actorRankingRequestId = 0;

    // 剧场模式与播放器
    const videoEl = ref(null);
    const videoSlotEls = [null, null];
    const activeVideoSlot = ref(0);
    const slotSources = ref(['', '']);
    const slotKeys = ref([0, 0]);
    const preloadedSlotUrl = ref('');
    const preloadedSlotReady = ref(false);
    const preloadFailedUrl = ref('');
    const NEAR_END_PRELOAD_SEC = 15;
    function setVideoSlotRef(slot, el) {
      videoSlotEls[slot] = el || null;
      if (slot === activeVideoSlot.value) {
        videoEl.value = el || null;
      }
    }
    const activeSeries = ref(null);
    const activeEpisodes = ref([]);
    const activeEpisodeIndex = ref(1);
    const isFavorited = ref(false);
    const isPlaying = ref(false);
    const isBuffering = ref(false);
    const videoErrorMessage = ref('');
    const currentTime = ref(0);
    const duration = ref(0);
    const bufferedPercent = ref(0);
    const SPEED_STEPS = ['0.75', '1.0', '1.25', '1.5', '2.0'];
    const playbackRate = ref('1.0');
    const showSpeedMenu = ref(false);
    function selectSpeed(rate) {
      playbackRate.value = rate;
      savePreferences({ playbackRate: rate });
      showSpeedMenu.value = false;
      changeSpeed();
      showOSD(`${rate}x 倍速`, 'speed');
    }
    function stepPlaybackSpeed(delta) {
      const idx = SPEED_STEPS.indexOf(String(playbackRate.value));
      const base = idx === -1 ? 1 : idx;
      const nextIdx = Math.max(0, Math.min(SPEED_STEPS.length - 1, base + delta));
      selectSpeed(SPEED_STEPS[nextIdx]);
    }
    const volume = ref(1.0);
    const isMuted = ref(false);
    const volumeIconId = computed(() => (
      (isMuted.value || Number(volume.value) <= 0)
        ? '#ic-volume-mute'
        : (Number(volume.value) < 0.5 ? '#ic-volume-low' : '#ic-volume')
    ));
    const videoResolution = ref({ width: 0, height: 0 });

    // ================= 摸鱼小窗 (Mini Player) =================
    const miniPinned = ref(true);
    const miniProtection = ref(readLocalPreference('hongguo.mini.protect', '1') !== '0');
    const miniOpacity = ref(Number(readLocalPreference('hongguo.mini.opacity', '1')) || 1);
    const bossKeyHint = isMac ? '⌘⌥B' : 'Ctrl+Alt+B';
    const hostUnsubscribers = [];
    let miniWasPlayingBeforeHide = false;
    const miniWindowActive = ref(false);
    let miniActiveToastAt = 0;
    let miniWheelSaveTimer = null;
    const MINI_OPACITIES = [1, 0.9, 0.75, 0.55, 0.35];
    const MINI_SPEEDS = ['1.0', '1.25', '1.5', '2.0', '0.75'];

    function readLocalPreference(key, fallback) {
      try {
        const raw = window.localStorage?.getItem(key);
        return raw == null ? fallback : raw;
      } catch (_) {
        return fallback;
      }
    }
    function writeLocalPreference(key, value) {
      try { window.localStorage?.setItem(key, String(value)); } catch (_) {}
    }

    const resolutionText = computed(() => {
      const w = videoResolution.value.width;
      const h = videoResolution.value.height;
      if (!w || !h) return '';
      const minDim = Math.min(w, h);
      if (minDim >= 2160) return '4K';
      if (minDim >= 1440) return '2K';
      if (minDim >= 1080) return '1080p';
      if (minDim >= 720) return '720p';
      if (minDim >= 540) return '540p';
      if (minDim >= 480) return '480p';
      if (minDim >= 360) return '360p';
      return `${minDim}p`;
    });

    const resolutionTitle = computed(() => {
      const w = videoResolution.value.width;
      const h = videoResolution.value.height;
      if (!w || !h) return '分辨率加载中';
      return `当前视频分辨率：${w} × ${h} (${resolutionText.value})`;
    });
    const watchedMap = ref(new Map()); // seriesId -> Set(epIndexes)
    let progressTimer = null;
    let pendingResumeSec = 0;
    let progressReady = false;
    let lastNearEndPrefetch = 0;
    let theaterRequest = 0;
    let catalogScrollTop = 0;
    let fullscreenExitAt = 0;
    let sidebarWasOpenBeforeFullscreen = null;
    const toastText = ref('');
    const osdMessage = ref('');
    const osdIcon = ref('');
    let toastTimer, osdTimer;
    const sidebarOpen = ref(true);
    const episodeSortDesc = ref(false);
    const isScrubbing = ref(false);
    const isFullscreen = ref(false);
    const isControlsHidden = ref(false);
    let controlsHideTimer = null;
    const previewTime = ref(0);
    const previewPercent = ref(0);
    const showPreview = ref(false);
    const previewTooltipLeft = computed(() => `clamp(28px, ${previewPercent.value}%, calc(100% - 28px))`);
    const showDramaDetailModal = ref(false);
    const relatedSeasons = ref([]);
    const isCheckingSeasons = ref(false);
    const seriesBaseTitle = ref('');
    const showSeasonsModal = ref(false);
    const sidebarTab = ref('episodes'); // 'episodes' | 'seasons' | 'detail'
    const titleCopied = ref(false);
    let titleCopiedTimer = null;
    const seasonsCache = new Map();
    let currentSeasonsRequest = 0;
    const showAppMenu = ref(false);
    const showUpdateModal = ref(false);
    const updateBannerDismissed = ref(false);
    const confirmResetBundled = ref(false);
    const isDesktopUpdaterAvailable = Boolean(
      typeof window !== 'undefined' &&
      !isMiniMode &&
      window.hongguoDesktop?.getUpdateState
    );
    const updateState = ref({
      status: 'idle',
      currentVersion: '',
      bundledVersion: '',
      isHotUpdated: false,
      isPackaged: false,
      rolledBackFrom: null,
      latestVersion: '',
      publishedAt: '',
      releaseNotes: '',
      releaseUrl: '',
      downloadSize: 0,
      asarSize: 0,
      compatibility: { compatible: true, reasons: [] },
      progress: { downloadedBytes: 0, totalBytes: 0, percent: 0, speedBps: 0 },
      sourceLabel: '',
      downloadedVersion: '',
      lastCheckedAt: 0,
      error: '',
      autoCheckUpdates: true,
      skippedVersion: '',
      silentNotice: false,
      previouslyFailed: false
    });
    const hasUpdateBadge = computed(() => {
      if (!isDesktopUpdaterAvailable) return false;
      const st = updateState.value;
      if (st.status === 'downloaded') return true;
      if ((st.status === 'available' || st.status === 'incompatible') && st.latestVersion) {
        if (st.skippedVersion && st.skippedVersion === st.latestVersion) return false;
        if (st.previouslyFailed) return false;
        return true;
      }
      return false;
    });
    const updateMenuBadgeText = computed(() => {
      if (!hasUpdateBadge.value) return '';
      if (updateState.value.status === 'downloaded') return '待重启';
      return updateState.value.latestVersion ? `v${updateState.value.latestVersion}` : '新版本';
    });
    const showUpdateBanner = computed(() => {
      if (!isDesktopUpdaterAvailable || showUpdateModal.value || updateBannerDismissed.value) return false;
      const st = updateState.value;
      if (st.rolledBackFrom) return true;
      if (st.status === 'downloaded') return true;
      if ((st.status === 'available' || st.status === 'incompatible') && st.silentNotice) return true;
      return false;
    });
    const updateStatusLabel = computed(() => {
      const map = {
        idle: '准备就绪',
        checking: '正在检查',
        available: '发现新版本',
        incompatible: '需重装整包',
        'up-to-date': '已是最新',
        downloading: '下载中',
        verifying: '校验中',
        downloaded: '待重启生效',
        error: '检查异常'
      };
      return map[updateState.value.status] || '准备就绪';
    });
    const currentDeviceId = ref('');
    const isResettingDevice = ref(false);
    const danmakuEnabled = ref(true);
    const showDanmakuSettings = ref(false);
    const danmakuLayer = ref(null);
    let danmakuEngine = null;
    let danmakuResizeObserver = null;
    function stopDanmakuAnimation() {
      danmakuResizeObserver?.disconnect();
      danmakuResizeObserver = null;
      danmakuEngine?.destroy();
      danmakuEngine = null;
    }

    // 根据文本长度和点赞标识预估弹幕的物理渲染像素宽度
    function estimateDanmakuWidth(text, likes = 0) {
      let width = 12; // 基础边距
      const str = String(text || '');
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        // ASCII 半角字符约 10px，全角/中文约 20px (对应 font-size: 20px)
        width += (code >= 0x20 && code <= 0x7e) ? 10 : 20;
      }
      if (likes > 0) {
        const likeStr = '+' + likes;
        width += 6 + likeStr.length * 8;
      }
      return width;
    }

    // 计算两相邻弹幕在同一轨道上不发生碰撞（间距 >= 8px）所需的最小时间差（秒）
    function calculateRequiredGap(wPrev, wNext, screenWidth, duration) {
      const gapPrev = duration * (wPrev + 8) / (screenWidth + wPrev);
      const gapNext = duration * (wNext + 8) / (screenWidth + wNext);
      return Math.max(gapPrev, gapNext);
    }

    // 基于真实物理时空长度与多轨道连续调度的弹幕“高赞优先”优选算法
    function prioritizeDanmakuItems(items, options = {}) {
      if (!Array.isArray(items) || !items.length) return [];
      const likesPriority = options.likesPriority !== false;
      if (!likesPriority) return [...items];

      const rows = Math.max(1, Number(options.rows) || 3);
      const screenWidth = Math.max(320, Number(options.screenWidth) || 800);
      const speedOption = options.speed || 'medium';
      const speedFactor = { fast: 12, medium: 16, slow: 20 }[speedOption] || 16;
      const duration = speedFactor;

      // 提取并预估每条弹幕的物理属性
      const candidates = items.map((item, index) => {
        const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
        const time = Number(item.time) || 0;
        const width = estimateDanmakuWidth(item.text, likes);
        return {
          raw: item,
          time,
          likes,
          width,
          index
        };
      });

      // 严格按时间先后排序；同时间点按点赞数降序优先
      candidates.sort((a, b) => {
        if (a.time !== b.time) return a.time - b.time;
        if (b.likes !== a.likes) return b.likes - a.likes;
        return a.index - b.index;
      });

      // 初始化每一条轨道的排期列表
      const tracks = Array.from({ length: rows }, () => ({ items: [] }));

      for (const c of candidates) {
        let freeTrackIndex = -1;
        let minGapToLast = Infinity;

        // 1. 查找是否存在无需发生阻挡冲突即可容纳 c 的空闲轨道
        for (let k = 0; k < rows; k++) {
          const trackItems = tracks[k].items;
          if (trackItems.length === 0) {
            freeTrackIndex = k;
            break;
          }
          const prev = trackItems[trackItems.length - 1];
          const reqGap = calculateRequiredGap(prev.width, c.width, screenWidth, duration);
          if (c.time >= prev.time + reqGap) {
            const gap = c.time - (prev.time + reqGap);
            if (gap < minGapToLast) {
              minGapToLast = gap;
              freeTrackIndex = k;
            }
          }
        }

        if (freeTrackIndex !== -1) {
          tracks[freeTrackIndex].items.push(c);
          continue;
        }

        // 2. 所有轨道均处于阻挡期（发生同屏碰撞冲突！）
        // 若当前弹幕拥有更高的点赞数，则淘汰正在阻挡它的低赞/0赞弹幕
        if (c.likes > 0) {
          let bestReplaceTrack = -1;
          let minIncumbentLikes = c.likes; // 必须严格低于 c 的点赞数
          let maxRemainingBlock = -Infinity;

          for (let k = 0; k < rows; k++) {
            const trackItems = tracks[k].items;
            const incumbent = trackItems[trackItems.length - 1];
            if (incumbent.likes >= c.likes) continue; // 现有弹幕点赞数不低于 c，不能替代

            // 检查剔除现有弹幕后，c 与该轨道倒数第二条弹幕是否无冲突
            let canReplace = true;
            if (trackItems.length >= 2) {
              const prevBefore = trackItems[trackItems.length - 2];
              const reqGapWithPrev = calculateRequiredGap(prevBefore.width, c.width, screenWidth, duration);
              if (c.time < prevBefore.time + reqGapWithPrev) {
                canReplace = false;
              }
            }

            if (canReplace) {
              const reqGap = calculateRequiredGap(incumbent.width, c.width, screenWidth, duration);
              const remainingBlock = (incumbent.time + reqGap) - c.time;

              // 优选原则：优先淘汰点赞最低的；若同为 0 赞，淘汰阻挡时间最长的
              if (incumbent.likes < minIncumbentLikes ||
                  (incumbent.likes === minIncumbentLikes && remainingBlock > maxRemainingBlock)) {
                minIncumbentLikes = incumbent.likes;
                maxRemainingBlock = remainingBlock;
                bestReplaceTrack = k;
              }
            }
          }

          if (bestReplaceTrack !== -1) {
            // 舍弃并替换该轨道上的低赞/0赞弹幕，让高赞弹幕上屏
            tracks[bestReplaceTrack].items.pop();
            tracks[bestReplaceTrack].items.push(c);
          }
        }
      }

      // 收集所有成功上轨的弹幕并恢复严格的时间戳顺序
      const result = [];
      for (let k = 0; k < rows; k++) {
        for (const entry of tracks[k].items) {
          result.push(entry.raw);
        }
      }

      result.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
      return result;
    }

    function startDanmakuAnimation() {
      if (!danmakuEnabled.value || !videoEl.value || !danmakuLayer.value || typeof Danmaku === 'undefined') return;
      if (danmakuEngine) {
        if (videoEl.value && !videoEl.value.paused) {
          danmakuEngine.play?.();
        }
        return;
      }
      const layer = danmakuLayer.value;
      const prioritized = prioritizeDanmakuItems(danmakuItems.value, {
        rows: danmakuRows.value,
        speed: danmakuSpeed.value,
        screenWidth: layer.offsetWidth || 800,
        likesPriority: danmakuLikesPriority.value
      });
      const comments = prioritized.map(item => ({
        time: item.time,
        likes: Number(item.likes) || 0,
        render() {
          const text = document.createElement('span');
          text.className = 'danmaku-item';
          text.style.color = danmakuColor(item);
          text.textContent = item.text;
          if (item.likes > 0) {
            const likes = document.createElement('sup');
            likes.className = 'danmaku-likes';
            likes.textContent = '+' + item.likes;
            text.appendChild(likes);
          }
          return text;
        }
      }));
      danmakuEngine = new Danmaku({ container: layer, media: videoEl.value, comments, speed: danmakuSpeedForWidth(layer.offsetWidth) });
      if (videoEl.value && !videoEl.value.paused) {
        danmakuEngine.seek?.();
        danmakuEngine.play?.();
      }
      const resize = () => {
        if (!danmakuEngine || !layer.offsetWidth || !layer.offsetHeight) return;
        danmakuEngine.speed = danmakuSpeedForWidth(layer.offsetWidth);
        danmakuEngine.resize();
      };
      if (typeof ResizeObserver !== 'undefined') {
        danmakuResizeObserver = new ResizeObserver(resize);
        danmakuResizeObserver.observe(layer);
      }
    }
    function refreshDanmakuEngine() {
      stopDanmakuAnimation();
      nextTick(startDanmakuAnimation);
    }
    const changedPreferences = new Set();
    let preferencesQueue = Promise.resolve();
    function savePreferences(values) {
      Object.keys(values).forEach(key => changedPreferences.add(key));
      preferencesQueue = preferencesQueue.then(async () => {
        const response = await fetch('/api/preferences', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
        if (!response.ok) throw new Error('保存失败');
      }).catch(() => notify('播放器设置保存失败'));
    }
    async function loadPreferences() {
      try {
        const response = await fetch('/api/preferences');
        if (!response.ok) throw new Error('读取失败');
        const prefs = await response.json();
        const refs = { danmakuEnabled, danmakuRows, danmakuOpacity, danmakuSpeed, danmakuLikesPriority, volume, isMuted, playbackRate, fitMode };
        for (const [key, value] of Object.entries(prefs)) {
          if (refs[key] && !changedPreferences.has(key)) refs[key].value = value;
        }
        if (!danmakuEnabled.value) stopDanmakuAnimation();
        if (videoEl.value) {
          videoEl.value.volume = Number(volume.value);
          videoEl.value.muted = isMuted.value;
          videoEl.value.playbackRate = Number(playbackRate.value);
        }
      } catch (_) { /* Keep defaults when stored preferences cannot be read. */ }
    }
    const danmakuSpeed = ref('medium');
    function danmakuSpeedForWidth(width) {
      return Math.max(1, width / ({ fast: 12, medium: 16, slow: 20 }[danmakuSpeed.value] || 16));
    }
    watch(danmakuSpeed, () => {
      if (danmakuEngine && danmakuLayer.value?.offsetWidth) danmakuEngine.speed = danmakuSpeedForWidth(danmakuLayer.value.offsetWidth);
    });
    const danmakuRows = ref(3);
    const danmakuLikesPriority = ref(true);
    function toggleLikesPriority() {
      danmakuLikesPriority.value = !danmakuLikesPriority.value;
      savePreferences({ danmakuLikesPriority: danmakuLikesPriority.value });
      refreshDanmakuEngine();
    }
    const danmakuOpacity = ref(0.8);
    const danmakuItems = ref([]);
    const danmakuStatus = ref('');
    let danmakuKey = '';
    let danmakuRequest = 0;
    let danmakuAbortController = null;
    async function loadDanmaku(force = false) {
      const vid = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value)?.vid;
      const seriesId = activeSeries.value?.series_id;
      const key = `${seriesId}:${vid}`;
      if (!danmakuEnabled.value || !vid || !seriesId || (!force && key === danmakuKey)) return;
      danmakuKey = key;
      const request = ++danmakuRequest;
      danmakuAbortController?.abort();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      danmakuAbortController = controller;
      danmakuItems.value = [];
      refreshDanmakuEngine();
      danmakuStatus.value = '弹幕加载中';
      try {
        const fetchOpts = controller ? { signal: controller.signal } : undefined;
        const response = await fetch(`/api/danmaku/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}${force ? '?fresh=1' : ''}`, fetchOpts);
        if (!response.ok) throw new Error('请求失败');
        const data = await response.json();
        if (request !== danmakuRequest) return;
        danmakuItems.value = Array.isArray(data.items) ? data.items : [];
        refreshDanmakuEngine();
        danmakuStatus.value = data.notice || (data.success ? `弹幕 ${danmakuItems.value.length} 条` : '弹幕加载失败');
      } catch (err) {
        if (err?.name === 'AbortError') return;
        if (request === danmakuRequest) danmakuStatus.value = '弹幕加载失败';
      }
    }
    function toggleDanmaku() {
      danmakuEnabled.value = !danmakuEnabled.value;
      savePreferences({ danmakuEnabled: danmakuEnabled.value });
      if (danmakuEnabled.value) { loadDanmaku(true); nextTick(startDanmakuAnimation); }
      else { stopDanmakuAnimation(); danmakuAbortController?.abort(); danmakuRequest++; danmakuKey = ''; danmakuItems.value = []; }
    }
    // 全剧统一点赞数档位，500 赞及以上使用最高热度颜色。
    function danmakuColor(item) {
      const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
      if (likes >= 500) return '#ff7777';
      if (likes >= 100) return '#ffad72';
      if (likes >= 20) return '#ffd87a';
      if (likes >= 1) return '#a8dcff';
      return '#ffffff';
    }
    watch([danmakuLayer, videoEl, danmakuRows, danmakuLikesPriority], refreshDanmakuEngine, { flush: 'post' });
    const showAboutModal = ref(false);
    const appVersion = ref('');
    const showShortcutsModal = ref(false);

    // ================= 红果账号与进度同步 =================
    const accountStatus = ref({
      logged_in: false,
      user: null,
      expires_at: 0,
      expired: false,
      storage_encrypted: false,
      notice: '',
      sync: {
        syncing: false,
        last_sync_at: 0,
        last_pull_at: 0,
        last_error: '',
        last_notice: '',
        last_summary: null,
        need_relogin: false,
        pending_count: 0,
      },
    });
    const showAccountModal = ref(false);
    const qrLoading = ref(false);
    const qrImage = ref('');
    const qrToken = ref('');
    const qrState = ref('idle'); // 'idle' | 'pending' | 'scanned' | 'expired' | 'error'
    const qrNotice = ref('');
    const isSyncingAccount = ref(false);
    const syncModeRunning = ref('');
    let qrPollTimer = null;

    const accountNeedsRelogin = computed(() => Boolean(
      accountStatus.value.logged_in &&
      (accountStatus.value.expired || accountStatus.value.sync?.need_relogin)
    ));
    const accountButtonLabel = computed(() => {
      if (!accountStatus.value.logged_in) return '账号登录';
      if (accountNeedsRelogin.value) return '登录已过期';
      return accountStatus.value.user?.name || '红果账号';
    });
    const accountButtonTitle = computed(() => {
      if (!accountStatus.value.logged_in) return '扫码登录红果账号，同步手机与电脑观看进度';
      if (accountNeedsRelogin.value) return '红果账号登录态已失效，点击重新扫码';
      return '红果账号已连接，点击查看或同步观看进度';
    });

    function formatSyncTime(ts, withDate = false) {
      const num = Number(ts);
      if (!Number.isFinite(num) || num <= 0) return '';
      const d = new Date(num);
      const pad = n => String(n).padStart(2, '0');
      const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      if (!withDate) return hm;
      return `${d.getMonth() + 1}/${d.getDate()} ${hm}:${pad(d.getSeconds())}`;
    }

    function applyAccountStatusPayload(data) {
      if (!data || typeof data !== 'object' || typeof data.logged_in !== 'boolean') return false;
      accountStatus.value = {
        logged_in: Boolean(data.logged_in),
        user: data.user || null,
        expires_at: Number(data.expires_at) || 0,
        expired: Boolean(data.expired),
        storage_encrypted: Boolean(data.storage_encrypted),
        notice: String(data.notice || ''),
        sync: data.sync && typeof data.sync === 'object' ? data.sync : accountStatus.value.sync,
      };
      return true;
    }

    function stopQrPolling() {
      if (qrPollTimer) {
        clearTimeout(qrPollTimer);
        qrPollTimer = null;
      }
    }

    async function pollLoginStep(expectedToken) {
      if (!showAccountModal.value || !expectedToken || expectedToken !== qrToken.value) return;
      try {
        const res = await fetch('/api/account/login/poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: expectedToken }),
        });
        const data = await res.json();
        if (!showAccountModal.value || expectedToken !== qrToken.value) return;
        if (data?.status === 'confirmed') {
          stopQrPolling();
          qrState.value = 'idle';
          qrImage.value = '';
          qrToken.value = '';
          await fetchAccountStatus();
          if (data.anonymous_warning) {
            notify(data.anonymous_warning);
          } else if (data.sync_summary) {
            notify(`登录成功，已合并 ${data.sync_summary.pulled_merged || 0} 部云端记录并同步 ${data.sync_summary.pushed || 0} 部本地进度`);
          } else {
            notify('红果账号登录成功');
          }
          if (currentTab.value === 'history' && viewMode.value === 'catalog') loadCatalog();
          else if (currentTab.value === 'recommend' && viewMode.value === 'catalog') {
            recommendMode.value = 'auto';
            loadCatalog();
          }
          return;
        }
        if (data?.status === 'expired') {
          stopQrPolling();
          qrState.value = 'expired';
          qrNotice.value = data.notice || '二维码已过期，请刷新';
          return;
        }
        if (data?.success === false) {
          stopQrPolling();
          qrState.value = 'error';
          qrNotice.value = data.notice || data.error || '登录状态检查失败，请刷新重试';
          return;
        }
        qrState.value = data?.scanned ? 'scanned' : 'pending';
        qrNotice.value = data?.scanned
          ? '已扫码，请在手机红果 App 上确认登录'
          : '请打开「红果免费短剧」App（我的 → 右上角菜单 → 扫一扫），切勿用微信/抖音/系统相机扫码';
        qrPollTimer = setTimeout(() => pollLoginStep(expectedToken), 2000);
      } catch (_) {
        if (!showAccountModal.value || expectedToken !== qrToken.value) return;
        qrPollTimer = setTimeout(() => pollLoginStep(expectedToken), 2500);
      }
    }

    async function requestLoginQr() {
      stopQrPolling();
      qrLoading.value = true;
      qrState.value = 'idle';
      qrNotice.value = '';
      qrImage.value = '';
      qrToken.value = '';
      try {
        const res = await fetch('/api/account/login/qrcode', { method: 'POST' });
        const data = await res.json();
        if (data?.success && data.qrcode && data.token) {
          qrImage.value = data.qrcode;
          qrToken.value = data.token;
          qrState.value = 'pending';
          qrNotice.value = '请打开「红果免费短剧」App（我的 → 右上角菜单 → 扫一扫），切勿用微信/抖音/系统相机扫码';
          qrPollTimer = setTimeout(() => pollLoginStep(data.token), 2000);
        } else {
          qrState.value = 'error';
          qrNotice.value = data?.notice || data?.error || '获取登录二维码失败，请重试';
        }
      } catch (_) {
        qrState.value = 'error';
        qrNotice.value = '获取登录二维码网络异常，请重试';
      } finally {
        qrLoading.value = false;
      }
    }

    async function fetchAccountStatus({ autoSync = false } = {}) {
      try {
        const res = await fetch('/api/account/status');
        if (!res?.ok) return null;
        const data = await res.json();
        if (!applyAccountStatusPayload(data)) return null;
        if (autoSync && data.logged_in && !data.expired && !data.sync?.need_relogin) {
          triggerAccountSync('auto', { silent: true });
        }
        return data;
      } catch (_) {
        return null;
      }
    }

    async function openAccountModal() {
      showAppMenu.value = false;
      showAccountModal.value = true;
      await fetchAccountStatus();
      if (!accountStatus.value.logged_in || accountNeedsRelogin.value) {
        requestLoginQr();
      }
    }

    function closeAccountModal() {
      showAccountModal.value = false;
      stopQrPolling();
    }

    async function triggerAccountSync(mode = 'manual', { silent = false } = {}) {
      if (isSyncingAccount.value) return null;
      if (!accountStatus.value.logged_in) {
        if (!silent) openAccountModal();
        return null;
      }
      isSyncingAccount.value = true;
      syncModeRunning.value = mode;
      try {
        const res = await fetch('/api/account/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode }),
        });
        const data = await res.json();
        if (data?.status) applyAccountStatusPayload(data.status);
        else if (data?.sync) accountStatus.value = { ...accountStatus.value, sync: data.sync };

        if (data?.need_relogin) {
          if (!silent) notify(data.notice || '登录态已失效，请重新扫码登录');
        } else if (data?.success) {
          if (!silent) notify(data.notice || '观看进度同步完成');
          if (currentTab.value === 'history' && viewMode.value === 'catalog' && (data.summary?.pulled_merged > 0 || !silent)) {
            loadCatalog();
          } else if (currentTab.value === 'recommend' && viewMode.value === 'catalog' && data.summary?.pulled_merged > 0) {
            refreshRecommendWatchedBadges();
          }
        } else if (!silent) {
          notify(data?.notice || data?.error || '同步失败，已保留本地进度');
        }
        return data;
      } catch (_) {
        if (!silent) notify('同步网络异常，已保留本地进度');
        return null;
      } finally {
        isSyncingAccount.value = false;
        syncModeRunning.value = '';
      }
    }

    async function logoutAccount() {
      stopQrPolling();
      try {
        await fetch('/api/account/logout', { method: 'POST' });
        accountStatus.value = {
          logged_in: false,
          user: null,
          expires_at: 0,
          expired: false,
          storage_encrypted: accountStatus.value.storage_encrypted,
          notice: '',
          sync: {
            syncing: false,
            last_sync_at: 0,
            last_pull_at: 0,
            last_error: '',
            last_notice: '',
            last_summary: null,
            need_relogin: false,
            pending_count: 0,
          },
        };
        qrImage.value = '';
        qrToken.value = '';
        qrState.value = 'idle';
        notify('已退出红果账号，本地观影历史已保留');
        if (currentTab.value === 'recommend' && viewMode.value === 'catalog') {
          recommendMode.value = 'auto';
          loadCatalog();
        }
        requestLoginQr();
      } catch (_) {
        notify('退出登录失败，请稍后重试');
      }
    }

    function toggleAppMenu() {
      showAppMenu.value = !showAppMenu.value;
    }

    function closeAppMenu() {
      showAppMenu.value = false;
    }

    async function fetchDeviceInfo() {
      try {
        const response = await fetch('/api/device');
        const data = await response.json();
        if (data?.device_id) {
          currentDeviceId.value = data.device_id;
        }
      } catch (_) {}
    }

    async function resetDevice() {
      showAppMenu.value = false;
      if (isResettingDevice.value) return;
      isResettingDevice.value = true;
      notify('正在向官方注册并生成新设备...');
      try {
        const response = await fetch('/api/device/reset', { method: 'POST' });
        const data = await response.json();
        if (data?.success && data?.device?.device_id) {
          currentDeviceId.value = data.device.device_id;
          notify(`已生成新设备 ID: ${data.device.device_id}`);
          if (viewMode.value === 'theater' && typeof loadDanmaku === 'function') {
            loadDanmaku(true);
          }
        } else {
          notify(data?.error || '生成新设备失败，请稍后重试');
        }
      } catch (err) {
        notify('生成新设备网络异常: ' + (err.message || '请重试'));
      } finally {
        isResettingDevice.value = false;
      }
    }

    function openAboutModal() {
      showAppMenu.value = false;
      showAboutModal.value = true;
      fetch('/api/system/version').then(res => {
        if (!res.ok) throw new Error('version unavailable');
        return res.json();
      }).then(data => { appVersion.value = typeof data.version === 'string' ? data.version : ''; }).catch(() => { appVersion.value = ''; });
      fetchDeviceInfo();
    }

    function closeAboutModal() {
      showAboutModal.value = false;
    }

    function openShortcutsModal() {
      showAppMenu.value = false;
      showShortcutsModal.value = true;
    }

    function closeShortcutsModal() {
      showShortcutsModal.value = false;
    }

    async function openLogDir() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-dir', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开系统日志目录');
        } else {
          notify(res?.error || '未能打开日志目录');
        }
      } catch (e) {
        notify('打开日志目录失败');
      }
    }

    async function openLogFile() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-file', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开当前运行日志');
        } else {
          notify(res?.error || '未能打开运行日志');
        }
      } catch (e) {
        notify('打开运行日志失败');
      }
    }

    function openGithubRepo() {
      showAppMenu.value = false;
      window.open('https://github.com/big-li99/hongguo-open-player', '_blank');
    }

    function formatBytes(bytes) {
      const num = Number(bytes) || 0;
      if (num <= 0) return '0 B';
      if (num < 1024) return `${num} B`;
      if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
      return `${(num / (1024 * 1024)).toFixed(2)} MB`;
    }

    function applyUpdateStateSnapshot(next) {
      if (!next || typeof next !== 'object') return;
      const prevVersion = updateState.value.latestVersion;
      const prevStatus = updateState.value.status;
      updateState.value = {
        ...updateState.value,
        ...next,
        compatibility: {
          compatible: next.compatibility?.compatible !== false,
          reasons: Array.isArray(next.compatibility?.reasons) ? next.compatibility.reasons : []
        },
        progress: {
          downloadedBytes: Number(next.progress?.downloadedBytes) || 0,
          totalBytes: Number(next.progress?.totalBytes) || 0,
          percent: Number(next.progress?.percent) || 0,
          speedBps: Number(next.progress?.speedBps) || 0
        }
      };
      if (next.currentVersion && !appVersion.value) {
        appVersion.value = next.currentVersion;
      }
      if (next.latestVersion && next.latestVersion !== prevVersion && next.silentNotice) {
        updateBannerDismissed.value = false;
      }
      if (next.status === 'downloaded' && prevStatus !== 'downloaded') {
        updateBannerDismissed.value = false;
      }
    }

    async function syncUpdateState() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.getUpdateState();
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
      } catch (_) {}
    }

    async function triggerManualUpdateCheck() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.checkForUpdates({ manual: true });
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
      } catch (_) {
        notify('检查更新失败，请稍后重试');
      }
    }

    function openUpdateModal(autoCheck = false) {
      showAppMenu.value = false;
      confirmResetBundled.value = false;
      showUpdateModal.value = true;
      if (autoCheck && !['downloading', 'verifying', 'downloaded', 'checking'].includes(updateState.value.status)) {
        triggerManualUpdateCheck();
      } else {
        syncUpdateState();
      }
    }

    function openUpdateFromAbout() {
      showAboutModal.value = false;
      openUpdateModal(true);
    }

    function closeUpdateModal() {
      showUpdateModal.value = false;
      confirmResetBundled.value = false;
    }

    function dismissUpdateBanner() {
      updateBannerDismissed.value = true;
      if (updateState.value.rolledBackFrom) {
        dismissRollbackNotice();
      }
    }

    async function dismissRollbackNotice() {
      updateBannerDismissed.value = true;
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.dismissUpdateRollback();
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
      } catch (_) {}
    }

    async function startUpdateDownload() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.downloadUpdate();
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
      } catch (_) {
        notify('启动下载失败，请稍后重试');
      }
    }

    async function cancelUpdateDownload() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.cancelUpdateDownload();
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
        notify('已取消下载更新');
      } catch (_) {}
    }

    async function restartToApplyUpdate() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.restartToApplyUpdate();
        if (res && !res.ok) {
          notify(res.error || '当前环境不支持自动重启');
        }
      } catch (_) {
        notify('重启应用失败，请手动重启以完成更新');
      }
    }

    async function skipCurrentUpdate() {
      if (!isDesktopUpdaterAvailable) return;
      const version = updateState.value.latestVersion;
      if (!version) return;
      try {
        const res = await window.hongguoDesktop.skipUpdateVersion(version);
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
        updateBannerDismissed.value = true;
        closeUpdateModal();
        notify(`已跳过 v${version}，后续将不再主动提示该版本`);
      } catch (_) {}
    }

    async function toggleAutoCheckUpdates(enabled) {
      if (!isDesktopUpdaterAvailable) return;
      try {
        const res = await window.hongguoDesktop.setAutoCheckUpdates(Boolean(enabled));
        if (res?.ok && res.state) applyUpdateStateSnapshot(res.state);
      } catch (_) {
        notify('保存自动检查设置失败');
      }
    }

    async function resetToBundledVersion() {
      if (!isDesktopUpdaterAvailable) return;
      confirmResetBundled.value = false;
      try {
        const res = await window.hongguoDesktop.resetToBundledVersion();
        if (res && !res.ok) {
          notify(res.error || '恢复内置版本失败');
        }
      } catch (_) {
        notify('恢复内置版本失败');
      }
    }

    async function openUpdateReleasePage() {
      if (!isDesktopUpdaterAvailable) return;
      try {
        await window.hongguoDesktop.openUpdateReleasePage();
      } catch (_) {
        notify('无法打开 Release 页面');
      }
    }

    function setControlsHidden(hidden) {
      isControlsHidden.value = hidden;
      if (typeof document !== 'undefined' && document.body?.classList) {
        document.body.classList.toggle('hide-cursor', Boolean(hidden && (isFullscreen.value || isMiniMode)));
      }
    }

    function handleWindowMouseMove() {
      if ((isFullscreen.value || isMiniMode) && isControlsHidden.value) {
        resetControlsTimer();
      }
    }

    function clearControlsTimer() {
      clearTimeout(controlsHideTimer);
    }

    function resetControlsTimer() {
      if (isControlsHidden.value) {
        setControlsHidden(false);
      }
      clearTimeout(controlsHideTimer);
      if (showDanmakuSettings.value || showSpeedMenu.value) return;
      if ((isFullscreen.value || isMiniMode) && isPlaying.value && !isScrubbing.value) {
        controlsHideTimer = setTimeout(() => {
          if (showDanmakuSettings.value || showSpeedMenu.value) return;
          if ((isFullscreen.value || isMiniMode) && isPlaying.value && !isScrubbing.value) {
            setControlsHidden(true);
          }
        }, 2500);
      }
    }
    function previewSeek(event) {
      const rect = event.currentTarget.getBoundingClientRect();
      const fraction = rect.width ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
      previewPercent.value = fraction * 100;
      previewTime.value = fraction * duration.value;
      showPreview.value = true;
    }
    function seekFromSlider(event) {
      if (!videoEl.value || !Number.isFinite(duration.value) || duration.value <= 0) return;
      const target = Math.max(0, Math.min(duration.value, Number(event.target.value)));
      videoEl.value.currentTime = target;
      currentTime.value = target;
      danmakuEngine?.seek?.();
    }
    function startScrubbing(event) {
      isScrubbing.value = true;
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      event.target.setPointerCapture?.(event.pointerId);
    }
    function finishScrubbing(event) {
      isScrubbing.value = false;
      showPreview.value = false;
      saveProgressNow();
      event?.target?.blur?.();
      keepPlayerFocus();
      danmakuEngine?.seek?.();
      resetControlsTimer();
    }
    function notify(message) {
      toastText.value = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastText.value = ''; }, 4000);
    }
    function showOSD(message, icon = '') {
      osdMessage.value = message;
      osdIcon.value = icon;
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => { osdMessage.value = ''; osdIcon.value = ''; }, 1000);
    }
    function fullscreenChanged() {
      const active = Boolean(typeof document !== 'undefined' && document.fullscreenElement);
      const prev = isFullscreen.value;
      isFullscreen.value = active;
      if (!active) {
        fullscreenExitAt = Date.now();
        if (prev && sidebarWasOpenBeforeFullscreen !== null) {
          sidebarOpen.value = sidebarWasOpenBeforeFullscreen;
          sidebarWasOpenBeforeFullscreen = null;
        }
        setControlsHidden(false);
        clearTimeout(controlsHideTimer);
      } else {
        if (!prev) {
          sidebarWasOpenBeforeFullscreen = sidebarOpen.value;
          sidebarOpen.value = false;
        }
        resetControlsTimer();
      }
    }
    function reportClientLog(level, message, extra) {
      try {
        fetch('/api/client-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level, tag: 'ClientPlayer', message, extra })
        }).catch(() => {});
      } catch (_) {}
    }

    // 当前选集分组
    const currentGroup = ref({ start: 1, end: 30 });
    const streamRefreshTick = ref(0);
    let bytevc2Session = null;
    let bytevc2Fallback = null;
    let bytevc2FallbackActive = false;

    function probeHevcSupportSync() {
      try {
        const probe = document?.createElement?.('video');
        if (!probe || typeof probe.canPlayType !== 'function') return true;
        return Boolean(
          probe.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') ||
          probe.canPlayType('video/mp4; codecs="hev1.1.6.L120.90"')
        );
      } catch (_) {
        return true;
      }
    }

    const hevcSupported = ref(probeHevcSupportSync());
    let runtimeHevcFallbackTriggered = false;

    if (hevcSupported.value && typeof navigator !== 'undefined' && typeof navigator.mediaCapabilities?.decodingInfo === 'function') {
      navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
          width: 1080,
          height: 1920,
          bitrate: 400000,
          framerate: 30
        }
      }).then(info => {
        if (info && info.supported === false) {
          hevcSupported.value = false;
        }
      }).catch(() => {});
    }

    function buildStreamUrl(episodeIndex, { refreshTick = 0 } = {}) {
      const ep = activeEpisodes.value.find(e => e.vid_index === episodeIndex);
      if (!ep || !ep.vid) return '';
      // 计算后续分集便于服务端批量拉取与无感预加载
      const nextEp1 = activeEpisodes.value.find(e => e.vid_index === episodeIndex + 1);
      const nextEp2 = activeEpisodes.value.find(e => e.vid_index === episodeIndex + 2);
      const nextEp3 = activeEpisodes.value.find(e => e.vid_index === episodeIndex + 3);
      const nextList = [nextEp1?.vid, nextEp2?.vid, nextEp3?.vid].filter(Boolean);
      const params = [];
      if (window.Bytevc2Stream?.supported()) params.push('mse=1');
      if (!hevcSupported.value) params.push('hevc=0');
      if (nextEp1?.vid) params.push(`next_vid=${encodeURIComponent(nextEp1.vid)}`);
      if (nextList.length > 1) params.push(`next_vids=${encodeURIComponent(nextList.join(','))}`);
      if (refreshTick > 0) params.push(`refresh=${refreshTick}`);
      return `/api/stream/${ep.vid}${params.length ? '?' + params.join('&') : ''}`;
    }

    // 当前播放直链 (通过本地边下边解代理)
    const currentStreamUrl = computed(() => buildStreamUrl(activeEpisodeIndex.value, { refreshTick: streamRefreshTick.value }));
    const nextEpisodeStreamUrl = computed(() => buildStreamUrl(activeEpisodeIndex.value + 1));

    function clearStandbyPreload() {
      const standbySlot = 1 - activeVideoSlot.value;
      const hadStandby = Boolean(slotSources.value[standbySlot] || preloadedSlotUrl.value);
      preloadedSlotUrl.value = '';
      preloadedSlotReady.value = false;
      preloadFailedUrl.value = '';
      if (hadStandby) {
        try { videoSlotEls[standbySlot]?.pause?.(); } catch (_) {}
        slotSources.value = standbySlot === 0 ? ['', slotSources.value[1]] : [slotSources.value[0], ''];
        slotKeys.value = standbySlot === 0 ? [slotKeys.value[0] + 1, slotKeys.value[1]] : [slotKeys.value[0], slotKeys.value[1] + 1];
      }
    }

    function setActiveSlotSource(url, { forceRecreate = false } = {}) {
      const slot = activeVideoSlot.value;
      const normalized = url || '';
      const changed = slotSources.value[slot] !== normalized;
      if (!changed && !forceRecreate) return;
      slotSources.value = slot === 0 ? [normalized, slotSources.value[1]] : [slotSources.value[0], normalized];
      slotKeys.value = slot === 0 ? [slotKeys.value[0] + 1, slotKeys.value[1]] : [slotKeys.value[0], slotKeys.value[1] + 1];
    }

    function clearAllVideoSlots() {
      for (const el of videoSlotEls) {
        try { el?.pause?.(); } catch (_) {}
      }
      preloadedSlotUrl.value = '';
      preloadedSlotReady.value = false;
      preloadFailedUrl.value = '';
      slotSources.value = ['', ''];
      slotKeys.value = [slotKeys.value[0] + 1, slotKeys.value[1] + 1];
    }

    function maybePreloadNextEpisode(remaining) {
      if (!isPlaying.value || isScrubbing.value) return;
      if (!Number.isFinite(duration.value) || duration.value <= 0) return;
      if (!Number.isFinite(remaining) || remaining <= 0) return;
      const nearEnd = remaining <= NEAR_END_PRELOAD_SEC || (duration.value < 24 && currentTime.value >= duration.value * 0.55);
      if (!nearEnd) return;
      const nextUrl = nextEpisodeStreamUrl.value;
      if (!nextUrl || nextUrl === preloadedSlotUrl.value || nextUrl === preloadFailedUrl.value) return;
      const standbySlot = 1 - activeVideoSlot.value;
      preloadedSlotUrl.value = nextUrl;
      preloadedSlotReady.value = false;
      slotSources.value = standbySlot === 0 ? [nextUrl, slotSources.value[1]] : [slotSources.value[0], nextUrl];
    }

    watch(currentStreamUrl, nextUrl => {
      if (viewMode.value !== 'theater') return;
      const normalized = nextUrl || '';
      if (slotSources.value[activeVideoSlot.value] === normalized) return;
      clearStandbyPreload();
      setActiveSlotSource(normalized, { forceRecreate: true });
    });

    const playedPercent = computed(() => {
      if (!duration.value || duration.value <= 0) return 0;
      return Math.min(100, (currentTime.value / duration.value) * 100);
    });

    // 分集按 30 集一组分组
    const episodeGroups = computed(() => {
      const total = activeEpisodes.value.length;
      if (total === 0) return [];
      const groups = [];
      const size = 30;
      for (let i = 1; i <= total; i += size) {
        groups.push({
          start: i,
          end: Math.min(i + size - 1, total)
        });
      }
      return groups;
    });

    // 当前分组下的集数列表
    const currentGroupEpisodes = computed(() => {
      const { start, end } = currentGroup.value;
      return activeEpisodes.value.filter(e => e.vid_index >= start && e.vid_index <= end);
    });

    const displayedGroupEpisodes = computed(() => (
      episodeSortDesc.value ? [...currentGroupEpisodes.value].reverse() : currentGroupEpisodes.value
    ));

    function toggleEpisodeSort() {
      episodeSortDesc.value = !episodeSortDesc.value;
      keepPlayerFocus();
    }

    function syncEpisodeGroupAndScroll(targetIndex, { scroll = true } = {}) {
      const group = episodeGroups.value.find(g => targetIndex >= g.start && targetIndex <= g.end);
      if (group) currentGroup.value = group;
      if (!scroll) return;
      nextTick(() => {
        const grid = episodeGridEl.value;
        const activeBtn = grid?.querySelector?.(`.episode-btn[data-ep-index="${targetIndex}"]`);
        activeBtn?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      });
    }

    function locateCurrentEpisode() {
      sidebarTab.value = 'episodes';
      syncEpisodeGroupAndScroll(activeEpisodeIndex.value, { scroll: true });
      keepPlayerFocus();
    }

    // ================= 目录、继续观看、快捷收藏与数据获取 =================

    function dedupeDramas(items, existing = []) {
      const seen = new Set(existing.map(item => String(item?.series_id || '')).filter(Boolean));
      const out = [];
      for (const item of Array.isArray(items) ? items : []) {
        const sid = String(item?.series_id || '');
        if (!sid || seen.has(sid)) continue;
        seen.add(sid);
        out.push(item);
      }
      return out;
    }

    function getContinueProgressPercent(item) {
      if (!item) return 10;
      const total = Number(item.episode_count) || 0;
      const ep = Number(item.episode_index || item.watched_index) || 0;
      if (total > 0 && ep > 0) {
        return Math.min(100, Math.max(4, Math.round((ep / total) * 100)));
      }
      const dur = Number(item.duration_sec) || 0;
      const pos = Number(item.position_sec) || 0;
      if (dur > 0 && pos >= 0) {
        return Math.min(100, Math.max(4, Math.round((pos / dur) * 100)));
      }
      return 12;
    }

    async function loadContinueWatching() {
      try {
        const res = await fetch('/api/history');
        if (!res?.ok) return;
        const rows = await res.json();
        if (!Array.isArray(rows)) return;
        continueWatchingList.value = rows.slice(0, 5).map(item => ({
          ...item,
          watched_index: item.episode_index || item.watched_index || 1
        }));
      } catch (_) {}
    }

    function syncContinueWatchingInPlace(series, epIndex, posSec = 0, durSec = 0) {
      if (!series?.series_id || !(epIndex > 0)) return;
      const sid = String(series.series_id);
      const entry = {
        series_id: sid,
        series_title: series.series_title || '',
        cover: series.cover || '',
        episode_index: epIndex,
        watched_index: epIndex,
        episode_count: Number(series.total || activeEpisodes.value.length) || 0,
        position_sec: Number(posSec) || 0,
        duration_sec: Number(durSec) || 0
      };
      const rest = continueWatchingList.value.filter(item => String(item?.series_id || '') !== sid);
      continueWatchingList.value = [entry, ...rest].slice(0, 5);
    }

    async function loadFavoriteIds() {
      try {
        const res = await fetch('/api/favorites');
        if (!res?.ok) return;
        const rows = await res.json();
        if (!Array.isArray(rows)) return;
        favoriteIds.value = new Set(rows.map(item => String(item?.series_id || '')).filter(Boolean));
      } catch (_) {}
    }

    function setFavoriteIdState(seriesId, fav) {
      const sid = String(seriesId || '');
      if (!sid) return;
      const next = new Set(favoriteIds.value);
      if (fav) next.add(sid);
      else next.delete(sid);
      favoriteIds.value = next;
    }

    function isDramaFavorited(seriesId) {
      return favoriteIds.value.has(String(seriesId || ''));
    }

    async function toggleCardFavorite(drama, event) {
      event?.stopPropagation?.();
      const sid = String(drama?.series_id || '');
      if (!sid) return;
      try {
        const response = await fetch('/api/favorites/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: sid,
            series_title: drama.series_title || '',
            cover: drama.cover || '',
            episode_count: drama.episode_count || drama.total || 0,
          }),
        });
        if (!response.ok) throw new Error('操作失败');
        const res = await response.json();
        const fav = Boolean(res?.is_favorite);
        setFavoriteIdState(sid, fav);
        if (String(activeSeries.value?.series_id || '') === sid) isFavorited.value = fav;
        if (currentTab.value === 'favorites' && !fav) {
          currentDramas.value = currentDramas.value.filter(item => String(item.series_id) !== sid);
        }
        notify(fav ? '已加入我的收藏' : '已取消收藏');
      } catch (_) {
        notify('收藏操作失败，请稍后重试');
      }
    }

    async function refreshRecommendWatchedBadges() {
      if (currentTab.value !== 'recommend' || currentDramas.value.length === 0) return;
      try {
        const res = await fetch('/api/history');
        if (!res?.ok) return;
        const rows = await res.json();
        if (!Array.isArray(rows) || currentTab.value !== 'recommend') return;
        continueWatchingList.value = rows.slice(0, 5).map(item => ({
          ...item,
          watched_index: item.episode_index || item.watched_index || 1
        }));
        const map = new Map(rows.map(item => [String(item?.series_id || ''), Number(item?.episode_index) || 0]));
        currentDramas.value = currentDramas.value.map(item => {
          const watched = map.get(String(item?.series_id || ''));
          return watched > 0 ? { ...item, watched_index: watched } : item;
        });
      } catch (_) {}
    }

    let catalogAbortController = null;
    const confirmClearHistory = ref(false);
    let confirmClearHistoryTimer = null;

    async function removeHistoryCard(drama, event) {
      event?.stopPropagation?.();
      const sid = drama?.series_id;
      if (!sid) return;
      try {
        const response = await fetch(`/api/history/${encodeURIComponent(sid)}`, { method: 'DELETE' });
        if (!response.ok) throw new Error('删除失败');
        currentDramas.value = currentDramas.value.filter(item => item.series_id !== sid);
        continueWatchingList.value = continueWatchingList.value.filter(item => String(item.series_id) !== String(sid));
        notify('已从本地观看历史移除');
      } catch (_) {
        notify('移除观看历史失败');
      }
    }

    async function clearAllHistory() {
      if (!confirmClearHistory.value) {
        confirmClearHistory.value = true;
        clearTimeout(confirmClearHistoryTimer);
        confirmClearHistoryTimer = setTimeout(() => { confirmClearHistory.value = false; }, 4000);
        return;
      }
      confirmClearHistory.value = false;
      clearTimeout(confirmClearHistoryTimer);
      try {
        const response = await fetch('/api/history', { method: 'DELETE' });
        if (!response.ok) throw new Error('清空失败');
        currentDramas.value = [];
        continueWatchingList.value = [];
        notify('已清空本地观看历史');
      } catch (_) {
        notify('清空观看历史失败');
      }
    }

    async function unfavoriteCard(drama, event) {
      event?.stopPropagation?.();
      const sid = drama?.series_id;
      if (!sid) return;
      try {
        const response = await fetch('/api/favorites/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: sid,
            series_title: drama.series_title || '',
            cover: drama.cover || '',
            episode_count: drama.episode_count || 0,
          }),
        });
        if (!response.ok) throw new Error('操作失败');
        currentDramas.value = currentDramas.value.filter(item => item.series_id !== sid);
        setFavoriteIdState(sid, false);
        if (activeSeries.value?.series_id === sid) isFavorited.value = false;
        notify('已取消收藏');
      } catch (_) {
        notify('取消收藏失败');
      }
    }

    async function loadCatalog() {
      const request = ++catalogRequest;
      confirmClearHistory.value = false;
      catalogAbortController?.abort();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      catalogAbortController = controller;
      loadingCatalog.value = true;
      loadingMoreCatalog.value = false;
      catalogError.value = null;
      catalogMoreError.value = '';
      loadingMoreRecommend.value = false;
      recommendMoreError.value = '';
      recommendCanFallbackAnonymous.value = false;
      try {
        const tab = currentTab.value;
        let url;
        if (submittedKeyword) {
          url = `/api/search?keyword=${encodeURIComponent(submittedKeyword)}&page=${currentPage.value}`;
        } else if (tab === 'recommend') {
          recommendCursor.value = '';
          url = `/api/recommend?refresh=1&mode=${encodeURIComponent(recommendMode.value)}`;
        } else if (tab === 'history' || tab === 'favorites') {
          url = `/api/${tab}`;
        } else {
          url = `/api/catalog?category=${tab}&page=${currentPage.value}`;
        }
        const fetchOpts = controller ? { signal: controller.signal } : undefined;
        const response = await fetch(url, fetchOpts);
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== catalogRequest) return;
        if (Array.isArray(data)) {
          currentDramas.value = data.map(item => ({ ...item, watched_index: item.episode_index }));
          hasMore.value = false;
          if (tab === 'history') {
            continueWatchingList.value = currentDramas.value.slice(0, 5);
          } else if (tab === 'favorites') {
            favoriteIds.value = new Set(currentDramas.value.map(item => String(item?.series_id || '')).filter(Boolean));
          }
        } else if (tab === 'recommend' && !submittedKeyword) {
          if (data.error || data.success === false) {
            recommendCanFallbackAnonymous.value = Boolean(data.can_fallback_anonymous);
            recommendMeta.value = {
              personalized: Boolean(data.personalized),
              fallback_reason: String(data.fallback_reason || ''),
              need_relogin: Boolean(data.need_relogin),
              notice: String(data.notice || data.error || ''),
              user: data.user || null,
            };
            throw new Error(data.error || '加载推荐失败');
          }
          currentDramas.value = dedupeDramas(data.results || []);
          recommendCursor.value = String(data.cursor || '');
          hasMore.value = Boolean(data.hasMore && recommendCursor.value);
          recommendMeta.value = {
            personalized: Boolean(data.personalized),
            fallback_reason: String(data.fallback_reason || ''),
            need_relogin: Boolean(data.need_relogin),
            notice: String(data.notice || ''),
            user: data.user || null,
          };
        } else {
          if (data.error || data.success === false) throw new Error(data.error || '加载失败');
          currentDramas.value = data.results || [];
          hasMore.value = !!data.hasMore;
        }
      } catch (err) {
        if (err?.name === 'AbortError' || request !== catalogRequest) return;
        console.error('加载短剧列表失败:', err);
        catalogError.value = err.message || '加载短剧列表失败，请重试';
        currentDramas.value = [];
        hasMore.value = false;
      } finally {
        if (request === catalogRequest) loadingCatalog.value = false;
      }
    }

    async function loadMoreCatalog() {
      const tab = currentTab.value;
      if (tab === 'recommend') return loadMoreRecommend();
      if (tab === 'history' || tab === 'favorites' || tab === 'actors') return;
      if (loadingCatalog.value || loadingMoreCatalog.value || !hasMore.value) return;
      const request = catalogRequest;
      const prevPage = currentPage.value;
      const nextPage = prevPage + 1;
      currentPage.value = nextPage;
      loadingMoreCatalog.value = true;
      catalogMoreError.value = '';
      try {
        const url = submittedKeyword
          ? `/api/search?keyword=${encodeURIComponent(submittedKeyword)}&page=${nextPage}`
          : `/api/catalog?category=${tab}&page=${nextPage}`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== catalogRequest || currentTab.value !== tab) return;
        if (data.error || data.success === false) {
          throw new Error(data.error || '加载更多短剧失败，请重试');
        }
        const appended = dedupeDramas(data.results || [], currentDramas.value);
        if (appended.length > 0) {
          currentDramas.value = [...currentDramas.value, ...appended];
        }
        hasMore.value = Boolean(data.hasMore && (data.results || []).length > 0);
      } catch (err) {
        if (request !== catalogRequest || currentTab.value !== tab) return;
        currentPage.value = prevPage;
        catalogMoreError.value = err.message || '加载更多短剧失败，请重试';
      } finally {
        if (request === catalogRequest) loadingMoreCatalog.value = false;
      }
    }

    function refreshRecommend(nextMode) {
      if (nextMode === 'auto' || nextMode === 'anonymous') {
        recommendMode.value = nextMode;
      }
      if (currentTab.value !== 'recommend') {
        currentTab.value = 'recommend';
        leaveTheater();
        closeActorDetail();
        searchKeyword.value = '';
        submittedKeyword = '';
        activeSearchQuery.value = '';
      }
      return loadCatalog();
    }

    async function loadMoreRecommend() {
      if (currentTab.value !== 'recommend' || loadingCatalog.value || loadingMoreRecommend.value || !hasMore.value || !recommendCursor.value) {
        return;
      }
      const request = catalogRequest;
      loadingMoreRecommend.value = true;
      recommendMoreError.value = '';
      try {
        const url = `/api/recommend?cursor=${encodeURIComponent(recommendCursor.value)}&mode=${encodeURIComponent(recommendMode.value)}`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== catalogRequest || currentTab.value !== 'recommend') return;
        if (data.error || data.success === false) {
          recommendMoreError.value = data.error || '加载更多推荐失败，请重试';
          if (data.code === 'CURSOR_EXPIRED') {
            recommendCursor.value = '';
            hasMore.value = false;
          }
          if (data.need_relogin) {
            recommendMeta.value = {
              ...recommendMeta.value,
              need_relogin: true,
              notice: data.error || '红果账号登录态已失效，请重新扫码登录',
            };
          }
          return;
        }
        const appended = dedupeDramas(data.results || [], currentDramas.value);
        if (appended.length > 0) {
          currentDramas.value = [...currentDramas.value, ...appended];
        }
        recommendCursor.value = String(data.cursor || recommendCursor.value);
        hasMore.value = Boolean(data.hasMore && recommendCursor.value);
      } catch (err) {
        if (request !== catalogRequest || currentTab.value !== 'recommend') return;
        recommendMoreError.value = err.message || '加载更多推荐失败，请重试';
      } finally {
        if (request === catalogRequest) loadingMoreRecommend.value = false;
      }
    }

    function loadSearchHistory() {
      const revision = searchHistoryRevision;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history');
        if (!response.ok) throw new Error('搜索历史读取失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => {});
    }

    function updateSearchHistory(action, keyword = '') {
      if (action !== 'clear' && (!keyword || keyword.length > 200)) return;
      const revision = ++searchHistoryRevision;
      const rest = searchHistory.value.filter(item => item !== keyword);
      searchHistory.value = action === 'clear' ? [] : action === 'add' ? [keyword, ...rest].slice(0, 10) : rest;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, keyword })
        });
        if (!response.ok) throw new Error('搜索历史保存失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => { notify('搜索历史保存失败'); });
    }

    function selectSearchHistory(keyword) {
      searchKeyword.value = keyword;
      handleSearch();
    }

    function onSearchFocusOut(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) showSearchHistory.value = false;
    }

    function clearSearch() {
      searchKeyword.value = '';
      if (currentTab.value === 'search') {
        exitSearch();
      } else {
        searchInputEl.value?.focus?.();
      }
    }

    function exitSearch() {
      searchKeyword.value = '';
      submittedKeyword = '';
      activeSearchQuery.value = '';
      showSearchHistory.value = false;
      switchTab(previousTab && previousTab !== 'search' ? previousTab : 'recommend');
    }

    async function handleSearch() {
      if (!searchKeyword.value.trim()) return;
      if (currentTab.value !== 'search') previousTab = currentTab.value;
      submittedKeyword = searchKeyword.value.trim();
      activeSearchQuery.value = submittedKeyword;
      showSearchHistory.value = false;
      updateSearchHistory('add', submittedKeyword);
      currentTab.value = 'search';
      currentPage.value = 1;
      catalogError.value = null;
      catalogMoreError.value = '';
      leaveTheater();
      scrollToTop({ instant: true });
      return loadCatalog();
    }

    function quickSearch(tag) {
      searchKeyword.value = tag;
      handleSearch();
    }

    function switchTab(tab) {
      if (tab !== 'search') previousTab = tab;
      currentTab.value = tab;
      catalogError.value = null;
      catalogMoreError.value = '';
      leaveTheater();
      closeActorDetail();
      searchKeyword.value = '';
      submittedKeyword = '';
      activeSearchQuery.value = '';
      scrollToTop({ instant: true });
      if (tab === 'actors') {
        actorPage.value = 1;
        actorError.value = '';
        actorMoreError.value = '';
        loadActorRankings();
      } else {
        // 切出剧星榜时立即使进行中的榜单请求失效，避免晚到数据污染
        actorRankingRequestId++;
        loadingActors.value = false;
        loadingMoreActors.value = false;
        if (tab === 'recommend') {
          recommendMode.value = 'auto';
          recommendCursor.value = '';
          recommendMoreError.value = '';
          recommendCanFallbackAnonymous.value = false;
          loadingMoreRecommend.value = false;
        }
        currentPage.value = 1;
        loadCatalog();
      }
    }

    function changePage(delta) {
      currentPage.value = Math.max(1, currentPage.value + delta);
      loadCatalog();
      scrollToTop();
    }

    function goHome() {
      switchTab('recommend');
    }

    function onMainScroll() {
      const top = mainScrollEl.value?.scrollTop || 0;
      const threshold = Math.max(760, (typeof window !== 'undefined' ? window.innerHeight || 720 : 720) * 1.5);
      showBackToTop.value = top > threshold;
    }

    function scrollToTop({ instant = false } = {}) {
      showBackToTop.value = false;
      if (mainScrollEl.value && typeof mainScrollEl.value.scrollTo === 'function') {
        mainScrollEl.value.scrollTo({ top: 0, behavior: instant ? 'auto' : 'smooth' });
      } else if (mainScrollEl.value) {
        mainScrollEl.value.scrollTop = 0;
      }
      window.scrollTo?.({ top: 0, behavior: instant ? 'auto' : 'smooth' });
    }

    // ================= 剧星榜（演员排行榜）逻辑 =================

    async function loadActorRankings() {
      const requestId = ++actorRankingRequestId;
      const targetPage = actorPage.value;
      const targetGender = actorGender.value;
      loadingActors.value = true;
      loadingMoreActors.value = false;
      actorError.value = '';
      actorMoreError.value = '';
      try {
        const query = targetGender && targetGender !== 'all'
          ? `/api/actors/ranking?page=${targetPage}&limit=20&gender=${targetGender}`
          : `/api/actors/ranking?page=${targetPage}`;
        const response = await fetch(query);
        const data = await response.json();

        // 校验请求新鲜度：若已被新请求取代、已切出剧星榜、当前展示页码或筛选性别已变更，丢弃旧响应
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorPage.value !== targetPage || actorGender.value !== targetGender) {
          return;
        }

        if (!response.ok || !data.success || !Array.isArray(data.actors)) {
          throw new Error(data.error || `加载剧星榜失败 (${response.status})`);
        }
        actors.value = data.actors;
        actorRankDate.value = data.rank_date || '';
        actorHasMore.value = !!data.has_more;
      } catch (err) {
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorPage.value !== targetPage || actorGender.value !== targetGender) {
          return;
        }
        console.error('加载剧星榜失败:', err);
        notify(err.message || '剧星榜加载失败，请重试');
        if (actorPage.value > 1) {
          // 若跨页或会话失效失败，安全返回第 1 页并刷新
          actorPage.value = 1;
          await loadActorRankings();
          return;
        }
        actorError.value = err.message || '剧星榜加载失败，请重试';
        actors.value = [];
        actorHasMore.value = false;
      } finally {
        if (requestId === actorRankingRequestId) {
          loadingActors.value = false;
        }
      }
    }

    async function loadMoreActors() {
      if (currentTab.value !== 'actors' || loadingActors.value || loadingMoreActors.value || !actorHasMore.value) {
        return;
      }
      const requestId = actorRankingRequestId;
      const targetGender = actorGender.value;
      const prevPage = actorPage.value;
      const nextPage = prevPage + 1;
      actorPage.value = nextPage;
      loadingMoreActors.value = true;
      actorMoreError.value = '';
      try {
        const query = targetGender && targetGender !== 'all'
          ? `/api/actors/ranking?page=${nextPage}&limit=20&gender=${targetGender}`
          : `/api/actors/ranking?page=${nextPage}`;
        const response = await fetch(query);
        const data = await response.json();
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorGender.value !== targetGender) {
          return;
        }
        if (!response.ok || !data.success || !Array.isArray(data.actors)) {
          throw new Error(data.error || `加载更多演员失败 (${response.status})`);
        }
        const seen = new Set(actors.value.map(a => String(a.actor_id)));
        const appended = data.actors.filter(a => a && a.actor_id && !seen.has(String(a.actor_id)));
        if (appended.length > 0) {
          actors.value = [...actors.value, ...appended];
        }
        actorHasMore.value = Boolean(data.has_more && data.actors.length > 0);
      } catch (err) {
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorGender.value !== targetGender) {
          return;
        }
        actorPage.value = prevPage;
        actorMoreError.value = err.message || '加载更多演员失败，请重试';
      } finally {
        if (requestId === actorRankingRequestId) {
          loadingMoreActors.value = false;
        }
      }
    }

    function switchActorGender(gender) {
      if (actorGender.value === gender) return;
      actorGender.value = gender;
      actorPage.value = 1;
      scrollToTop({ instant: true });
      loadActorRankings();
    }

    function changeActorPage(delta) {
      actorPage.value = Math.max(1, actorPage.value + delta);
      loadActorRankings();
      scrollToTop();
    }

    let lastFocusedBeforeActorModal = null;

    async function openActorDetail(actor) {
      if (!actor || !actor.actor_id) return;
      lastFocusedBeforeActorModal = typeof document !== 'undefined' ? document.activeElement : null;
      const requestId = ++currentActorRequestId;
      const targetActorId = String(actor.actor_id);

      activeActor.value = actor;
      activeActorDetail.value = null;
      actorWorks.value = [];
      actorWorksOffset.value = 0;
      actorWorksTotal.value = 0;
      actorWorksHasMore.value = false;
      loadingActorWorks.value = true;
      loadingMoreWorks.value = false;
      actorWorksError.value = '';
      reportClientLog('INFO', `打开演员主页: ${actor.name} (actorId=${targetActorId})`);

      nextTick(() => {
        if (typeof document?.querySelector === 'function') {
          const modal = document.querySelector('.actor-modal');
          const closeBtn = document.querySelector('.modal-close-btn');
          (closeBtn || modal)?.focus?.();
        }
      });

      try {
        const [detailRes, worksRes] = await Promise.allSettled([
          fetch(`/api/actors/${encodeURIComponent(targetActorId)}`).then(async r => {
            const json = await r.json();
            if (!r.ok || !json.success) throw new Error(json.error || `获取演员详情失败 (${r.status})`);
            return json;
          }),
          fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=0`).then(async r => {
            const json = await r.json();
            if (!r.ok || !json.success) throw new Error(json.error || `获取演员作品失败 (${r.status})`);
            return json;
          })
        ]);

        // 校验请求是否仍有效且仍属于当前打开的演员
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }

        if (detailRes.status === 'fulfilled' && detailRes.value?.success) {
          activeActorDetail.value = detailRes.value.actor;
          if (detailRes.value.actor?.avatar && activeActor.value) {
            activeActor.value.avatar = detailRes.value.actor.avatar;
          }
        }

        if (worksRes.status === 'fulfilled' && worksRes.value?.success) {
          const worksData = worksRes.value;
          actorWorks.value = worksData.works || [];
          actorWorksTotal.value = Number(worksData.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!worksData.has_more && actorWorks.value.length < actorWorksTotal.value;
          actorWorksError.value = '';
        } else {
          const errReason = worksRes.status === 'rejected' ? worksRes.reason?.message : (worksRes.value?.error || '作品列表加载失败');
          actorWorksError.value = errReason || '获取演员作品失败';
          actorWorks.value = [];
          actorWorksHasMore.value = false;
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          console.error('获取演员详情失败:', err);
          actorWorksError.value = err.message || '获取演员数据失败';
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingActorWorks.value = false;
        }
      }
    }

    async function loadMoreActorWorks() {
      if (!activeActor.value || loadingMoreWorks.value || !actorWorksHasMore.value) return;
      const requestId = currentActorRequestId;
      const targetActorId = String(activeActor.value.actor_id);
      const currentOffset = actorWorks.value.length;
      loadingMoreWorks.value = true;
      actorWorksError.value = '';

      try {
        const response = await fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=${currentOffset}`);
        const data = await response.json();
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }
        if (response.ok && data.success && Array.isArray(data.works)) {
          const existingIds = new Set(actorWorks.value.map(w => w.series_id));
          const newWorks = data.works.filter(w => !existingIds.has(w.series_id));
          actorWorks.value = [...actorWorks.value, ...newWorks];
          actorWorksTotal.value = Number(data.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!data.has_more && actorWorks.value.length < actorWorksTotal.value;
        } else {
          throw new Error(data.error || '加载更多作品失败');
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          console.error('加载更多作品失败:', err);
          notify(err.message || '加载更多作品失败，请重试');
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingMoreWorks.value = false;
        }
      }
    }

    async function retryLoadActorWorks() {
      if (!activeActor.value) return;
      const requestId = ++currentActorRequestId;
      const targetActorId = String(activeActor.value.actor_id);
      loadingActorWorks.value = true;
      actorWorksError.value = '';

      try {
        const response = await fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=0`);
        const data = await response.json();
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }
        if (response.ok && data.success && Array.isArray(data.works)) {
          actorWorks.value = data.works;
          actorWorksTotal.value = Number(data.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!data.has_more && actorWorks.value.length < actorWorksTotal.value;
          actorWorksError.value = '';
        } else {
          throw new Error(data.error || '获取演员作品失败');
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          actorWorksError.value = err.message || '获取演员作品失败，请重试';
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingActorWorks.value = false;
        }
      }
    }

    function closeActorDetail() {
      currentActorRequestId++;
      activeActor.value = null;
      activeActorDetail.value = null;
      actorWorks.value = [];
      actorWorksOffset.value = 0;
      actorWorksTotal.value = 0;
      actorWorksHasMore.value = false;
      actorWorksError.value = '';
      loadingActorWorks.value = false;
      loadingMoreWorks.value = false;
      if (lastFocusedBeforeActorModal && typeof lastFocusedBeforeActorModal.focus === 'function') {
        try { lastFocusedBeforeActorModal.focus(); } catch (_) {}
      }
      lastFocusedBeforeActorModal = null;
    }

    function onModalTabTrap(e, selector, onClose) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        onClose?.();
        return;
      }
      if (e.key === 'Tab' && typeof document?.querySelector === 'function') {
        const modal = document.querySelector(selector);
        if (!modal) return;
        const focusables = Array.from(modal.querySelectorAll(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href], input:not([disabled])'
        )).filter(el => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !modal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }

    function onActorModalKeydown(e) {
      onModalTabTrap(e, '.actor-modal', closeActorDetail);
    }

    function openDramaDetail() {
      if (!activeSeries.value) return;
      sidebarOpen.value = true;
      sidebarTab.value = 'detail';
      showDramaDetailModal.value = false;
    }

    function closeDramaDetail() {
      showDramaDetailModal.value = false;
      if (sidebarTab.value === 'detail') {
        sidebarTab.value = 'episodes';
      }
    }

    function openActorFromDrama(actor) {
      if (!actor || !actor.actor_id) return;
      openActorDetail({
        actor_id: actor.actor_id,
        name: actor.name,
        avatar: actor.avatar,
        score: ''
      });
    }

    function onDramaModalKeydown(e) {
      onModalTabTrap(e, '.drama-modal', closeDramaDetail);
    }

    function switchToRelatedActor(rel) {
      if (!rel || !rel.actor_id) return;
      openActorDetail({
        actor_id: rel.actor_id,
        name: rel.name,
        avatar: rel.avatar,
        intro: rel.intro,
        score: ''
      });
    }

    function playActorWork(work) {
      closeActorDetail();
      return openTheater(work);
    }

    function getRankChangeClass(change) {
      if (!change) return 'same';
      if (change.type === 1) return 'up';
      if (change.type === 2) return 'down';
      return 'same';
    }

    function onAvatarError(e) {
      if (!e?.target) return;
      e.target.onerror = null;
      e.target.src = '/assets/app-icon.png';
    }

    async function copyToClipboard(text, successMsg) {
      if (!text) return false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        } else if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
          const el = document.createElement('textarea');
          el.value = text;
          el.style.position = 'fixed';
          el.style.opacity = '0';
          document.body.appendChild(el);
          el.select();
          if (typeof document.execCommand === 'function') {
            document.execCommand('copy');
          }
          document.body.removeChild(el);
        }
        notify(successMsg || '已复制到剪贴板');
        return true;
      } catch (err) {
        console.warn('复制失败:', err);
        notify('复制失败，请手动选中文本复制');
        return false;
      }
    }

    async function copyDramaTitle() {
      const title = activeSeries.value?.series_title || '';
      if (!title) return;
      const ok = await copyToClipboard(title, `已复制剧名: 《${title}》`);
      if (ok) {
        titleCopied.value = true;
        clearTimeout(titleCopiedTimer);
        titleCopiedTimer = setTimeout(() => { titleCopied.value = false; }, 2000);
      }
    }

    const CHINESE_NUMS = {
      '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
      '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10
    };

    function parseChineseNumber(str) {
      if (!str) return null;
      str = String(str).trim();
      if (/^\d+$/.test(str)) return parseInt(str, 10);
      if (str.length === 1 && CHINESE_NUMS[str] !== undefined) return CHINESE_NUMS[str];
      if (str === '十') return 10;
      if (str.length === 2) {
        if (str[0] === '十' && CHINESE_NUMS[str[1]] !== undefined) return 10 + CHINESE_NUMS[str[1]];
        if (CHINESE_NUMS[str[0]] !== undefined && str[1] === '十') return CHINESE_NUMS[str[0]] * 10;
      }
      if (str.length === 3 && CHINESE_NUMS[str[0]] !== undefined && str[1] === '十' && CHINESE_NUMS[str[2]] !== undefined) {
        return CHINESE_NUMS[str[0]] * 10 + CHINESE_NUMS[str[2]];
      }
      return null;
    }

    const SEASON_PATTERNS = [
      /[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*(?:Season|S)\s*([0-9]+)[）)】\s]*$/i,
      /[（(【]\s*([0-9]+)\s*[）)】]$/i
    ];

    function parseSeasonInfo(rawTitle) {
      if (!rawTitle || typeof rawTitle !== 'string') {
        return { baseTitle: '', seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
      }
      const title = rawTitle.trim();
      for (const pattern of SEASON_PATTERNS) {
        const match = title.match(pattern);
        if (match) {
          const num = parseChineseNumber(match[1]);
          if (num && num > 0 && num <= 100) {
            const rawBase = title.slice(0, match.index).trim();
            const baseTitle = rawBase.replace(/[\s:：·_—\-]+$/, '').trim() || rawBase;
            if (baseTitle) {
              return { baseTitle, seasonNum: num, seasonLabel: `第${num}季`, isExplicit: true };
            }
          }
        }
      }
      const cleaned = title.replace(/[\s:：·_—\-]+$/, '').trim() || title;
      return { baseTitle: cleaned, seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
    }

    function normalizeBaseTitle(title) {
      return (title || '')
        .trim()
        .toLowerCase()
        .replace(/[：:]/g, ':')
        .replace(/[，,]/g, ',')
        .replace(/[！!]/g, '!')
        .replace(/[？?]/g, '')
        .replace(/[“”"']/g, '')
        .replace(/\s+/g, '');
    }

    async function fetchRelatedSeasons(series) {
      if (!series || !series.series_title) {
        relatedSeasons.value = [];
        seriesBaseTitle.value = '';
        return;
      }
      const requestId = ++currentSeasonsRequest;
      const { baseTitle, seasonNum, seasonLabel, isExplicit } = parseSeasonInfo(series.series_title);
      seriesBaseTitle.value = baseTitle;

      const currentItem = {
        series_id: series.series_id,
        series_title: series.series_title,
        cover: series.cover,
        total: series.episodes?.length || series.total,
        social_info: series.social_info,
        tags: series.tags,
        seasonNum,
        seasonLabel,
        isExplicit
      };

      const cached = seasonsCache.get(baseTitle);
      if (cached && Array.isArray(cached) && cached.length > 0) {
        relatedSeasons.value = cached;
        return;
      }

      isCheckingSeasons.value = true;
      try {
        const res1 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=1`).then(r => r.json());
        if (requestId !== currentSeasonsRequest) return;
        let list = Array.isArray(res1?.results) ? [...res1.results] : [];

        if (res1?.hasMore && list.length >= 5) {
          try {
            const res2 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=2`).then(r => r.json());
            if (requestId === currentSeasonsRequest && Array.isArray(res2?.results)) {
              list = list.concat(res2.results);
            }
          } catch (_) {}
        }
        if (requestId !== currentSeasonsRequest) return;

        const normBase = normalizeBaseTitle(baseTitle);
        const seenIds = new Set();
        const result = [];

        seenIds.add(currentItem.series_id);
        result.push(currentItem);

        for (const item of list) {
          if (!item || !item.series_id || seenIds.has(item.series_id)) continue;
          const parsed = parseSeasonInfo(item.series_title);
          const itemNormBase = normalizeBaseTitle(parsed.baseTitle);

          if (itemNormBase === normBase || (normBase.length >= 4 && itemNormBase.includes(normBase))) {
            seenIds.add(item.series_id);
            result.push({
              series_id: item.series_id,
              series_title: item.series_title,
              cover: item.cover,
              total: item.total,
              social_info: item.social_info,
              tags: item.tags,
              seasonNum: parsed.seasonNum,
              seasonLabel: parsed.seasonLabel,
              isExplicit: parsed.isExplicit
            });
          }
        }

        // 必须严格按季升序排好序: 1, 2, 3, ..., N
        result.sort((a, b) => {
          if (a.seasonNum !== b.seasonNum) return a.seasonNum - b.seasonNum;
          if (a.isExplicit && !b.isExplicit) return -1;
          if (!a.isExplicit && b.isExplicit) return 1;
          return (b.total || 0) - (a.total || 0);
        });

        seasonsCache.set(baseTitle, result);
        relatedSeasons.value = result;
      } catch (err) {
        if (requestId !== currentSeasonsRequest) return;
        console.warn('获取系列各季失败:', err);
        relatedSeasons.value = [currentItem];
      } finally {
        if (requestId === currentSeasonsRequest) {
          isCheckingSeasons.value = false;
        }
      }
    }

    function selectSeason(season) {
      if (!season || !season.series_id) return;
      if (season.series_id === activeSeries.value?.series_id) {
        closeSeasonsModal();
        return;
      }
      closeSeasonsModal();
      closeDramaDetail();
      sidebarTab.value = 'episodes';
      return openTheater(season);
    }

    function openSeasonsModal() {
      showSeasonsModal.value = true;
      if (typeof nextTick === 'function') {
        nextTick(() => {
          const modal = document?.querySelector?.('.seasons-modal');
          modal?.focus?.();
        });
      }
    }

    function closeSeasonsModal() {
      showSeasonsModal.value = false;
      keepPlayerFocus();
    }

    function onSeasonsModalKeydown(e) {
      onModalTabTrap(e, '.seasons-modal', closeSeasonsModal);
    }

    function searchSeriesGlobally(keyword) {
      closeSeasonsModal();
      closeDramaDetail();
      leaveTheater();
      searchKeyword.value = keyword || seriesBaseTitle.value;
      handleSearch();
    }

    function openSeasonsModalFromDetail() {
      openSeasonsModal();
    }

    // ================= 沉浸式剧场与播放逻辑 =================

    const showNextSeasonPrompt = ref(false);
    const nextSeasonCandidate = computed(() => {
      if (!activeSeries.value || !Array.isArray(relatedSeasons.value) || relatedSeasons.value.length < 2) return null;
      const idx = relatedSeasons.value.findIndex(s => String(s.series_id) === String(activeSeries.value.series_id));
      if (idx < 0 || idx + 1 >= relatedSeasons.value.length) return null;
      return relatedSeasons.value[idx + 1];
    });

    function playNextSeason() {
      const next = nextSeasonCandidate.value;
      if (!next) return;
      showNextSeasonPrompt.value = false;
      selectSeason(next);
    }

    function resetPlayback() {
      showNextSeasonPrompt.value = false;
      clearTimeout(videoClickTimer);
      videoClickTimer = null;
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      runtimeHevcFallbackTriggered = false;
      lastNearEndPrefetch = 0;
      danmakuAbortController?.abort();
      stopDanmakuAnimation();
      danmakuKey = '';
      progressReady = false;
      pendingResumeSec = 0;
      currentTime.value = 0;
      duration.value = 0;
      bufferedPercent.value = 0;
      isPlaying.value = false;
    }

    function leaveTheater() {
      theaterRequest++;
      saveProgressNow();
      if (videoEl.value && typeof videoEl.value.pause === 'function') videoEl.value.pause();
      resetPlayback();
      clearAllVideoSlots();
      videoResolution.value = { width: 0, height: 0 };
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      showDanmakuSettings.value = false;
      showSpeedMenu.value = false;
      showDramaDetailModal.value = false;
      showSeasonsModal.value = false;
      sidebarTab.value = 'episodes';
      viewMode.value = 'catalog';
      if (navigator.mediaSession) { navigator.mediaSession.playbackState = 'none'; navigator.mediaSession.metadata = null; }
    }

    async function openTheater(drama, options = {}) {
      const request = ++theaterRequest;
      // 仅在从列表态首次进入剧场前记录滚动位置，避免在剧场内换季时被覆盖成 0
      if (viewMode.value === 'catalog') {
        catalogScrollTop = mainScrollEl.value?.scrollTop ?? (typeof window !== 'undefined' ? window.scrollY || 0 : 0);
      }
      videoErrorMessage.value = '';
      isBuffering.value = true;
      reportClientLog('INFO', `打开短剧剧场: 《${drama.series_title || ''}》(seriesId=${drama.series_id})`);
      try {
        const detail = await fetch(`/api/series/${encodeURIComponent(drama.series_id)}`).then(r => r.json());
        if (request !== theaterRequest) return;
        if (!detail || !detail.episodes || detail.episodes.length === 0) {
          throw new Error(detail?.error || '获取该短剧分集失败，请重试');
        }

        if (!options.skipSave) saveProgressNow();
        if (videoEl.value) videoEl.value.pause();
        resetPlayback();
        clearStandbyPreload();
        if (!detail.intro && drama?.description) {
          detail.intro = drama.description;
        }
        if ((!detail.tags || detail.tags.length === 0) && Array.isArray(drama?.tags)) {
          detail.tags = drama.tags;
        }
        activeSeries.value = detail;
        if (!isMiniMode) fetchRelatedSeasons(detail);
        const watched = detail.saved_progress?.watched_indexes || [detail.saved_progress?.episode_index];
        watchedMap.value.set(detail.series_id, new Set(watched.filter(index => Number.isInteger(index) && index > 0)));
        activeEpisodes.value = detail.episodes;
        isFavorited.value = !!detail.is_favorite;
        setFavoriteIdState(detail.series_id, isFavorited.value);

        // 计算初始选集分组
        const groups = episodeGroups.value;
        currentGroup.value = groups[0] || { start: 1, end: 30 };

        // 默认恢复上次观看进度或第一集
        let targetIndex = detail.episodes[0].vid_index;
        let resumeSec = 0;
        if (detail.saved_progress) {
          targetIndex = Number(detail.saved_progress.episode_index) || 1;
          resumeSec = Number(detail.saved_progress.position_sec) || 0;
        }

        // 小窗/返回主窗等场景可由调用方指定精确的集数与播放位置
        const requestedIndex = Number(options.episodeIndex);
        if (Number.isInteger(requestedIndex) && requestedIndex > 0 && detail.episodes.some(ep => ep.vid_index === requestedIndex)) {
          targetIndex = requestedIndex;
          const requestedPosition = Number(options.resumeSec);
          resumeSec = Number.isFinite(requestedPosition) && requestedPosition > 0 ? requestedPosition : 0;
        }

        if (!detail.episodes.some(ep => ep.vid_index === targetIndex)) {
          targetIndex = detail.episodes[0].vid_index;
          resumeSec = 0;
        }
        activeEpisodeIndex.value = targetIndex;
        setActiveSlotSource(currentStreamUrl.value, { forceRecreate: true });
        loadDanmaku();
        syncEpisodeGroupAndScroll(targetIndex, { scroll: false });

        pendingResumeSec = resumeSec;
        viewMode.value = 'theater';

        await nextTick();
        syncEpisodeGroupAndScroll(targetIndex, { scroll: true });
        keepPlayerFocus();
        if (videoEl.value) {
          videoEl.value.play().catch(e => {
            console.log('自动播放需要用户交互唤醒:', e.message);
            isBuffering.value = false;
          });
        }
      } catch (err) {
        if (request !== theaterRequest) return;
        console.error('打开剧场失败:', err);
        notify('加载剧集失败: ' + err.message);
        isBuffering.value = false;
      }
    }

    function closeTheater() {
      const watchedSeries = activeSeries.value;
      const watchedSeriesId = watchedSeries?.series_id ? String(watchedSeries.series_id) : '';
      const watchedEp = Number(activeEpisodeIndex.value) || 0;
      const watchedPos = Number(currentTime.value) || 0;
      const watchedDur = Number(duration.value) || 0;
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      }
      leaveTheater();
      if (watchedSeries && watchedEp > 0) {
        syncContinueWatchingInPlace(watchedSeries, watchedEp, watchedPos, watchedDur);
      }
      if (['history', 'favorites'].includes(currentTab.value)) {
        loadCatalog();
      } else if (watchedSeriesId && watchedEp > 0 && currentDramas.value.length > 0) {
        // 退出播放返回列表页时保持顺序与滚动位置不变，原地更新刚看过剧集的进度角标。
        currentDramas.value = currentDramas.value.map(item => (
          String(item?.series_id || '') === watchedSeriesId
            ? { ...item, watched_index: watchedEp }
            : item
        ));
      }
      nextTick(() => {
        if (mainScrollEl.value) {
          mainScrollEl.value.scrollTop = catalogScrollTop;
          onMainScroll();
        }
        window.scrollTo?.(0, catalogScrollTop);
      });
    }

    function switchEpisode(ep, options = {}) {
      if (activeEpisodeIndex.value === ep.vid_index) return;
      const shouldAutoPlay = options.autoPlay !== false;
      const targetUrl = buildStreamUrl(ep.vid_index, { refreshTick: 0 });
      const standbySlot = 1 - activeVideoSlot.value;
      const standbyEl = videoSlotEls[standbySlot];
      const hasPreloadedStandby = Boolean(
        targetUrl &&
        slotSources.value[standbySlot] === targetUrl &&
        preloadedSlotUrl.value === targetUrl
      );
      const standbyReady = hasPreloadedStandby && (
        preloadedSlotReady.value ||
        Boolean(standbyEl && standbyEl.readyState >= 3)
      );
      const oldSlot = activeVideoSlot.value;
      const oldEl = videoSlotEls[oldSlot] || videoEl.value;

      saveProgressNow();
      resetPlayback();
      videoErrorMessage.value = '';
      streamRefreshTick.value = 0;

      if (hasPreloadedStandby) {
        try { oldEl?.pause?.(); } catch (_) {}
        activeVideoSlot.value = standbySlot;
        if (standbyEl) {
          videoEl.value = standbyEl;
        }
        preloadedSlotUrl.value = '';
        preloadedSlotReady.value = false;
        preloadFailedUrl.value = '';
        // 清空并销毁旧槽位，释放已播完剧集的解码器与缓冲内存，不影响已预加载的新槽位
        slotSources.value = oldSlot === 0 ? ['', slotSources.value[1]] : [slotSources.value[0], ''];
        slotKeys.value = oldSlot === 0 ? [slotKeys.value[0] + 1, slotKeys.value[1]] : [slotKeys.value[0], slotKeys.value[1] + 1];

        isBuffering.value = shouldAutoPlay && !standbyReady;
        if (shouldAutoPlay && standbyReady) {
          isPlaying.value = true;
        }
        activeEpisodeIndex.value = ep.vid_index;
        syncEpisodeGroupAndScroll(ep.vid_index, { scroll: true });
        loadDanmaku();
        currentTime.value = 0;

        const targetEl = videoEl.value;
        if (targetEl) {
          try { targetEl.currentTime = 0; } catch (_) {}
          targetEl.volume = Number(volume.value);
          targetEl.muted = isMuted.value;
          targetEl.playbackRate = parseFloat(playbackRate.value);
          if (targetEl.readyState >= 1 || (Number.isFinite(targetEl.duration) && targetEl.duration > 0)) {
            syncActiveVideoMetadata(targetEl);
            if (checkVideoDimensionsFallback(targetEl)) return;
          }
          if (targetEl.buffered?.length > 0 && duration.value > 0) {
            const bufferedEnd = targetEl.buffered.end(targetEl.buffered.length - 1);
            bufferedPercent.value = Math.min(100, (bufferedEnd / duration.value) * 100);
          }
          if (shouldAutoPlay) {
            const playPromise = targetEl.play?.();
            playPromise?.catch?.(e => {
              console.log('播放被策略拦截，等待用户交互:', e.message);
              isPlaying.value = false;
              isBuffering.value = false;
            });
          } else {
            targetEl.pause?.();
          }
        }
        keepPlayerFocus();
        return;
      }

      clearStandbyPreload();
      isBuffering.value = shouldAutoPlay;
      activeEpisodeIndex.value = ep.vid_index;
      setActiveSlotSource(currentStreamUrl.value, { forceRecreate: true });
      syncEpisodeGroupAndScroll(ep.vid_index, { scroll: true });
      loadDanmaku();
      currentTime.value = 0;

      nextTick(() => {
        if (videoEl.value) {
          videoEl.value.currentTime = 0;
          if (shouldAutoPlay) {
            videoEl.value.play().catch(e => {
              console.log('播放被策略拦截，等待用户交互:', e.message);
              isBuffering.value = false;
            });
          } else {
            videoEl.value.pause?.();
          }
        }
        keepPlayerFocus();
      });
    }

    function playPrevEpisode() {
      if (activeEpisodeIndex.value <= 1) return;
      const prev = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value - 1);
      if (prev) {
        switchEpisode(prev);
      }
    }

    function playNextEpisode() {
      if (activeEpisodeIndex.value >= activeEpisodes.value.length) return;
      const next = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value + 1);
      if (next) {
        switchEpisode(next);
      }
    }

    function togglePlay() {
      if (!videoEl.value) return;
      if (videoEl.value.paused) {
        videoEl.value.play().catch(console.error);
      } else {
        videoEl.value.pause();
      }
      keepPlayerFocus();
    }

    function seekByClick(e) {
      if (!videoEl.value || !duration.value) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const targetPercent = Math.max(0, Math.min(1, clickX / rect.width));
      videoEl.value.currentTime = targetPercent * duration.value;
      danmakuEngine?.seek?.();
      keepPlayerFocus();
    }

    function changeSpeed(event) {
      if (videoEl.value) {
        videoEl.value.playbackRate = parseFloat(playbackRate.value);
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function changeVolume(event) {
      if (videoEl.value) {
        videoEl.value.volume = parseFloat(volume.value);
        isMuted.value = (videoEl.value.volume === 0);
        videoEl.value.muted = isMuted.value;
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function toggleMute() {
      if (!videoEl.value) return;
      isMuted.value = !isMuted.value;
      savePreferences({ isMuted: isMuted.value });
      videoEl.value.muted = isMuted.value;
      showOSD(isMuted.value ? '静音' : '开启声音', isMuted.value ? 'volume-mute' : 'volume');
      keepPlayerFocus();
    }

    // 画面自适应模式: 'contain' (完整居中) | 'cover' (铺满视口)
    const fitMode = ref('contain');
    function toggleFitMode() {
      fitMode.value = fitMode.value === 'contain' ? 'cover' : 'contain';
      savePreferences({ fitMode: fitMode.value });
      showOSD(fitMode.value === 'contain' ? '适应画面' : '铺满画面', fitMode.value === 'contain' ? 'fit-contain' : 'fit-cover');
      keepPlayerFocus();
    }

    // 单击播放/暂停，双击切换全屏 (250ms 消抖防冲突)
    let videoClickTimer = null;
    function handleVideoClick() {
      if (videoClickTimer) {
        clearTimeout(videoClickTimer);
        videoClickTimer = null;
        toggleFullscreen();
      } else {
        videoClickTimer = setTimeout(() => {
          videoClickTimer = null;
          togglePlay();
        }, 250);
      }
    }

    function toggleFullscreen() {
      if (!videoEl.value) return;
      if (!document.fullscreenElement) {
        // 全屏以整个应用容器为目标，使侧栏抽屉、Toast 与演员弹窗在全屏下均正常可见
        const target =
          document.getElementById?.('app') ||
          videoEl.value.closest?.('.theater-view') ||
          videoEl.value.closest?.('.player-container') ||
          videoEl.value;
        target.requestFullscreen().catch(err => {
          notify('全屏模式调用失败: ' + err.message);
        });
      } else {
        document.exitFullscreen().catch(console.error);
      }
      keepPlayerFocus();
    }

    // ================= 摸鱼小窗控制 (置顶迷你播放器) =================
    function miniPayload() {
      return {
        seriesId: activeSeries.value?.series_id || '',
        seriesTitle: activeSeries.value?.series_title || '',
        episodeIndex: activeEpisodeIndex.value,
        positionSec: Number(currentTime.value) || 0,
        opacity: Number(miniOpacity.value) || 1,
        protect: miniProtection.value
      };
    }

    function applyMiniWindowPreferences() {
      const host = window.hongguoDesktop;
      if (!host) return;
      host.setMiniProtection?.(miniProtection.value);
      host.setMiniOpacity?.(Number(miniOpacity.value) || 1);
      host.setMiniAlwaysOnTop?.(miniPinned.value);
    }

    async function openMiniPlayer() {
      if (!activeSeries.value || !activeEpisodes.value.length) {
        notify('请先打开一部短剧再使用小窗播放');
        return;
      }
      const payload = miniPayload();
      if (window.hongguoDesktop?.openMiniPlayer) {
        saveProgressNow();
        videoEl.value?.pause?.();
        try {
          const result = await window.hongguoDesktop.openMiniPlayer(payload);
          if (result?.ok === false) {
            notify(result.error || '小窗打开失败');
          } else {
            miniWindowActive.value = true;
            clearStandbyPreload();
            if (result?.bossKeyRegistered === false) {
              notify(`已切换到置顶小窗（老板键 ${bossKeyHint} 与其他软件冲突，可点击顶部👁隐藏）`);
            } else {
              notify(`已切换到置顶小窗 · ${bossKeyHint} 一键隐藏`);
            }
          }
        } catch (err) {
          console.error('小窗打开失败:', err);
          notify('小窗打开失败：' + (err?.message || '未知错误'));
        }
      } else if (videoEl.value && typeof videoEl.value.requestPictureInPicture === 'function') {
        try {
          await videoEl.value.requestPictureInPicture();
        } catch (err) {
          console.error('画中画启动失败:', err);
          notify('画中画启动失败：' + (err?.message || '当前环境不支持'));
        }
      } else {
        notify('当前运行环境不支持小窗播放，请使用桌面版');
      }
      keepPlayerFocus();
    }

    function closeMiniPlayer() {
      saveProgressNow();
      videoEl.value?.pause?.();
      if (isMiniMode && activeSeries.value && window.hongguoDesktop?.notifyProgress) {
        window.hongguoDesktop.notifyProgress(miniPayload());
      }
      if (window.hongguoDesktop?.closeMiniPlayer) {
        window.hongguoDesktop.closeMiniPlayer();
        return;
      }
      if (typeof document !== 'undefined' && document.pictureInPictureElement) {
        document.exitPictureInPicture().catch(() => {});
      }
    }

    function hideMiniPlayer() {
      miniWasPlayingBeforeHide = isPlaying.value;
      saveProgressNow();
      videoEl.value?.pause?.();
      window.hongguoDesktop?.hideMiniPlayer?.();
    }

    async function returnToMainWindow() {
      saveProgressNow();
      videoEl.value?.pause?.();
      if (!window.hongguoDesktop?.returnToMainWindow) {
        closeMiniPlayer();
        return;
      }
      try {
        const result = await window.hongguoDesktop.returnToMainWindow(miniPayload());
        if (result?.ok === false) notify(result.error || '返回主窗口失败');
      } catch (err) {
        console.error('返回主窗口失败:', err);
        notify('返回主窗口失败');
      }
    }

    function toggleMiniProtection() {
      miniProtection.value = !miniProtection.value;
      writeLocalPreference('hongguo.mini.protect', miniProtection.value ? '1' : '0');
      window.hongguoDesktop?.setMiniProtection?.(miniProtection.value);
      notify(miniProtection.value ? '防录屏已开启：小窗不会出现在截图或录屏中' : '防录屏已关闭');
    }

    function cycleMiniOpacity() {
      const current = Number(miniOpacity.value) || 1;
      const index = MINI_OPACITIES.findIndex(value => Math.abs(value - current) < 0.02);
      miniOpacity.value = MINI_OPACITIES[(index + 1 + MINI_OPACITIES.length) % MINI_OPACITIES.length];
      writeLocalPreference('hongguo.mini.opacity', miniOpacity.value);
      window.hongguoDesktop?.setMiniOpacity?.(miniOpacity.value);
      showOSD(`不透明度 ${Math.round(miniOpacity.value * 100)}%`, 'contrast');
    }

    function toggleMiniPin() {
      miniPinned.value = !miniPinned.value;
      window.hongguoDesktop?.setMiniAlwaysOnTop?.(miniPinned.value);
      showOSD(miniPinned.value ? '小窗已置顶' : '已取消置顶', 'pin');
    }

    function cycleMiniSpeed() {
      const index = MINI_SPEEDS.indexOf(String(playbackRate.value));
      const next = MINI_SPEEDS[(index + 1) % MINI_SPEEDS.length];
      playbackRate.value = next;
      savePreferences({ playbackRate: next });
      if (videoEl.value) videoEl.value.playbackRate = Number(next);
      showOSD(`${next}x 倍速`, 'speed');
    }

    function toggleMiniDanmaku() {
      danmakuEnabled.value = !danmakuEnabled.value;
      writeLocalPreference('hongguo.mini.danmaku', danmakuEnabled.value ? '1' : '0');
      if (danmakuEnabled.value) {
        loadDanmaku(true);
        nextTick(startDanmakuAnimation);
      } else {
        stopDanmakuAnimation();
        danmakuRequest++;
        danmakuKey = '';
        danmakuItems.value = [];
      }
      showOSD(danmakuEnabled.value ? '弹幕已开启' : '弹幕已关闭', 'danmaku');
    }

    function handleMiniVideoClick() {
      togglePlay();
    }

    function refitMiniWindow() {
      const video = videoEl.value;
      if (!video || !video.videoWidth || !video.videoHeight) return;
      window.hongguoDesktop?.fitMiniToVideo?.(video.videoWidth, video.videoHeight, true);
      showOSD('窗口已贴合画面比例', 'minimize');
    }

    function handleMiniPlayRequest(payload) {
      if (!payload || !payload.seriesId) return;
      if (payload.seriesId === activeSeries.value?.series_id) {
        const target = activeEpisodes.value.find(ep => ep.vid_index === Number(payload.episodeIndex));
        const position = Number(payload.positionSec) || 0;
        if (target && target.vid_index !== activeEpisodeIndex.value) {
          if (position > 0) pendingResumeSec = position;
          switchEpisode(target);
        } else if (videoEl.value) {
          if (position > 0) {
            try { videoEl.value.currentTime = position; } catch (_) {}
          }
          videoEl.value.play().catch(() => {});
        }
      } else {
        openTheater(
          { series_id: payload.seriesId, series_title: payload.seriesTitle || '' },
          { episodeIndex: payload.episodeIndex, resumeSec: payload.positionSec }
        );
      }
    }

    function handleMiniVisibility(visible) {
      if (visible) {
        setControlsHidden(false);
        resetControlsTimer();
        keepPlayerFocus();
        if (miniWasPlayingBeforeHide) videoEl.value?.play?.().catch(() => {});
        miniWasPlayingBeforeHide = false;
        return;
      }
      miniWasPlayingBeforeHide = miniWasPlayingBeforeHide || isPlaying.value;
      videoEl.value?.pause?.();
      saveProgressNow();
    }

    async function initMiniPlayer() {
      applyMiniWindowPreferences();
      if (typeof document !== 'undefined' && document.body?.classList) document.body.classList.add('mini-window');
      changedPreferences.add('danmakuEnabled');
      changedPreferences.add('fitMode');
      danmakuEnabled.value = readLocalPreference('hongguo.mini.danmaku', '0') === '1';
      // 小窗默认完整显示画面；窗口会按视频真实宽高自动贴合。
      fitMode.value = 'contain';
      const seriesId = readBootParam('series');
      if (!seriesId) {
        notify('小窗未指定要播放的短剧');
        return;
      }
      await openTheater(
        { series_id: seriesId, series_title: readBootParam('title') || '' },
        { episodeIndex: Number(readBootParam('episode')) || 0, resumeSec: Number(readBootParam('position')) || 0 }
      );
      if (readBootParam('paused') === '1') videoEl.value?.pause?.();
    }

    async function toggleFavCurrent() {
      if (!activeSeries.value) return;
      try {
        const res = await fetch('/api/favorites/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: activeSeries.value.series_id,
            series_title: activeSeries.value.series_title,
            cover: activeSeries.value.cover,
            episode_count: activeSeries.value.total
          })
        }).then(r => r.json());
        if (res.error) throw new Error(res.error);
        isFavorited.value = !!res.is_favorite;
        setFavoriteIdState(activeSeries.value.series_id, isFavorited.value);
      } catch (err) {
        console.error('收藏切换失败:', err);
        notify('收藏保存失败，请稍后重试');
      } finally {
        keepPlayerFocus();
      }
    }

    // ================= 播放器事件回调 =================

    function onPlay(event) {
      if (event && event.target !== videoEl.value) return;
      if (!isMiniMode && miniWindowActive.value) {
        videoEl.value?.pause?.();
        if (Date.now() - miniActiveToastAt > 5000) {
          miniActiveToastAt = Date.now();
          notify('小窗正在播放，请在小窗中点击返回主窗口按钮继续播放');
        }
        return;
      }
      isPlaying.value = true;
      loadDanmaku();
      startDanmakuAnimation();
      danmakuEngine?.play?.();
      markWatched(activeEpisodeIndex.value);
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
      isBuffering.value = false;
      reportClientLog('INFO', `播放器起播: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集`);
      resetControlsTimer();
    }

    function checkVideoDimensionsFallback(video) {
      if (!video || !hevcSupported.value || runtimeHevcFallbackTriggered) return false;
      if (bytevc2Session || bytevc2FallbackActive) return false;
      if (typeof video.videoWidth !== 'number' || typeof video.videoHeight !== 'number') return false;
      if ((video.videoWidth > 0 && video.videoHeight > 0) || !(Number(video.duration) > 0)) return false;
      runtimeHevcFallbackTriggered = true;
      if (Number(video.currentTime) > 0) pendingResumeSec = Number(video.currentTime);
      isBuffering.value = true;
      reportClientLog('WARN', '检测到视频画面尺寸为 0x0，当前环境可能不支持 HEVC 解码，自动切换至兼容片源或转码播放');
      hevcSupported.value = false;
      clearStandbyPreload();
      setActiveSlotSource(currentStreamUrl.value, { forceRecreate: true });
      if (typeof nextTick === 'function') {
        nextTick(() => {
          videoEl.value?.play?.().catch(() => {});
        });
      }
      return true;
    }

    function onCanPlay(event) {
      if (event && event.target !== videoEl.value) return;
      if (checkVideoDimensionsFallback(videoEl.value)) return;
      isBuffering.value = false;
      if (videoEl.value?.videoWidth && videoEl.value?.videoHeight) {
        videoResolution.value = {
          width: videoEl.value.videoWidth,
          height: videoEl.value.videoHeight
        };
      }
    }

    function onPause(event) {
      if (event && event.target !== videoEl.value) return;
      isPlaying.value = false;
      danmakuEngine?.pause?.();
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
      saveProgressNow();
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
    }

    function syncActiveVideoMetadata(video) {
      if (!video) return;
      videoErrorMessage.value = '';
      progressReady = true;
      duration.value = video.duration || 0;
      if (video.videoWidth && video.videoHeight) {
        videoResolution.value = {
          width: video.videoWidth,
          height: video.videoHeight
        };
        if (isMiniMode) {
          window.hongguoDesktop?.fitMiniToVideo?.(video.videoWidth, video.videoHeight);
        }
      }
      video.volume = Number(volume.value);
      video.muted = isMuted.value;
      if (navigator.mediaSession && typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({ title: `${activeSeries.value?.series_title || ''} · 第 ${activeEpisodeIndex.value} 集`, artist: '红果开源播放器' });
      }
      reportClientLog('INFO', `视频元数据解析就绪: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集, 时长=${formatTime(duration.value)}, 画面=${video.videoWidth || 0}x${video.videoHeight || 0}`);
      video.playbackRate = parseFloat(playbackRate.value);
      if (pendingResumeSec > 0 && pendingResumeSec < duration.value) {
        try {
          video.currentTime = pendingResumeSec;
          danmakuEngine?.seek?.();
        } catch (e) {
          console.warn('恢复历史播放位置失败:', e);
        }
      }
      pendingResumeSec = 0;
    }

    function onLoadedMetadata(event) {
      if (event && event.target !== videoEl.value) return;
      syncActiveVideoMetadata(videoEl.value);
    }

    function onTimeUpdate(event) {
      if (isScrubbing.value) return;
      if (event && event.target !== videoEl.value) return;
      if (videoEl.value) {
        currentTime.value = videoEl.value.currentTime || 0;
        const rate = Number(videoEl.value.playbackRate) || 1;
        const remaining = (duration.value - currentTime.value) / rate;
        if (isPlaying.value && Number.isFinite(remaining) && remaining > 0 && remaining <= 45 && Date.now() - lastNearEndPrefetch >= 20000) {
          const next = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 1);
          if (next?.vid) {
            lastNearEndPrefetch = Date.now();
            const next2 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 2);
            const next3 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 3);
            const next4 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 4);
            const followVids = [next2?.vid, next3?.vid, next4?.vid].filter(Boolean);
            const queryParams = [];
            if (followVids.length) queryParams.push(`next_vids=${encodeURIComponent(followVids.join(','))}`);
            if (!hevcSupported.value) queryParams.push('hevc=0');
            const query = queryParams.length ? `?${queryParams.join('&')}` : '';
            fetch(`/api/prefetch/${encodeURIComponent(next.vid)}${query}`, { method: 'POST' }).catch(() => {});
          }
        }
        // 快播放完时在隐藏备用槽位提前缓冲并解码下一集，切集时秒播无黑屏
        maybePreloadNextEpisode(remaining);
        // 计算缓冲进度
        if (videoEl.value.buffered.length > 0 && duration.value > 0) {
          const bufferedEnd = videoEl.value.buffered.end(videoEl.value.buffered.length - 1);
          bufferedPercent.value = Math.min(100, (bufferedEnd / duration.value) * 100);
        }
      }
    }

    function onSlotPlay(slot, event) {
      if (slot !== activeVideoSlot.value) {
        try { event?.target?.pause?.(); } catch (_) {}
        return;
      }
      onPlay(event);
    }

    function onSlotPause(slot, event) {
      if (slot !== activeVideoSlot.value) return;
      onPause(event);
    }

    function onSlotCanPlay(slot, event) {
      if (slot === activeVideoSlot.value) {
        onCanPlay(event);
        return;
      }
      const src = slotSources.value[slot];
      if (src && src === preloadedSlotUrl.value) {
        preloadedSlotReady.value = true;
        try {
          if (event?.target && !event.target.paused) event.target.pause();
        } catch (_) {}
      }
    }

    function onSlotLoadedData(slot, event) {
      if (slot === activeVideoSlot.value) {
        onCanPlay(event);
        return;
      }
      const src = slotSources.value[slot];
      if (src && src === preloadedSlotUrl.value && event?.target?.readyState >= 3) {
        preloadedSlotReady.value = true;
      }
    }

    function onSlotLoadedMetadata(slot, event) {
      if (slot !== activeVideoSlot.value) {
        try {
          if (event?.target && !event.target.paused) event.target.pause();
        } catch (_) {}
        return;
      }
      onLoadedMetadata(event);
    }

    function onSlotTimeUpdate(slot, event) {
      if (slot !== activeVideoSlot.value) return;
      onTimeUpdate(event);
    }

    function onSlotEnded(slot, event) {
      if (slot !== activeVideoSlot.value) return;
      onEnded(event);
    }

    function onSlotWaiting(slot, event) {
      if (slot !== activeVideoSlot.value) return;
      if (event && event.target !== videoEl.value) return;
      isBuffering.value = true;
    }

    function onSlotPlaying(slot, event) {
      if (slot !== activeVideoSlot.value) return;
      if (event && event.target !== videoEl.value) return;
      isBuffering.value = false;
    }

    function onSlotError(slot, event) {
      if (slot === activeVideoSlot.value) {
        onVideoError(event);
        return;
      }
      const failedUrl = slotSources.value[slot];
      if (!failedUrl) return;
      // 预加载失败（如 ByteVC2 409 或瞬时波动）静默放弃，切集时回退常规加载，不打断当前播放
      clearStandbyPreload();
      preloadFailedUrl.value = failedUrl;
    }

    function handleMiniWheel(e) {
      if (!isMiniMode || !videoEl.value) return;
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      const next = Math.max(0, Math.min(1, Math.round((Number(volume.value) + delta) * 100) / 100));
      volume.value = next;
      isMuted.value = next === 0;
      videoEl.value.volume = next;
      videoEl.value.muted = isMuted.value;
      clearTimeout(miniWheelSaveTimer);
      miniWheelSaveTimer = setTimeout(() => {
        savePreferences({ volume: next, isMuted: isMuted.value });
      }, 300);
      showOSD(isMuted.value ? '静音' : `音量 ${Math.round(next * 100)}%`, isMuted.value ? 'volume-mute' : 'volume');
    }

    function onEnded(event) {
      if (event && event.target !== videoEl.value) return;
      if (activeEpisodeIndex.value >= activeEpisodes.value.length) {
        if (nextSeasonCandidate.value) {
          showNextSeasonPrompt.value = true;
          showOSD(`本季已完结，可继续观看《${nextSeasonCandidate.value.series_title}》`);
        }
        return;
      }
      console.log('[Player] 本集播放完成，正在无感自动切入下一集...');
      playNextEpisode();
    }

    async function onVideoError(e) {
      isBuffering.value = false;
      if (e?.target && e.target !== videoEl.value) return;
      // 小窗初始渲染尚未确定剧集时 src 为空，忽略这类无效的媒体错误。
      if (!currentStreamUrl.value && e?.target) return;
      if (bytevc2Session && bytevc2Fallback) { bytevc2Fallback(); return; }
      const code = videoEl.value?.error?.code;
      const message = videoEl.value?.error?.message || '';
      if (bytevc2FallbackActive) {
        reportClientLog('ERROR', `ByteVC2 完整转换播放失败: code=${code}, message=${message}`);
        videoErrorMessage.value = 'ByteVC2 视频转换或播放失败，请重试本集';
        return;
      }
      if (code !== 4) reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
      if (code === 3) {
        videoErrorMessage.value = '视频解码失败；请重试或更换分集，Windows 用户请确认已安装 HEVC 视频扩展';
      } else if (code === 4) {
        videoErrorMessage.value = '视频源加载或格式异常；请检查网络/代理设置，或重试切换分集';
        const streamUrl = currentStreamUrl.value;
        const currentEpIndex = activeEpisodeIndex.value;
        if (streamUrl) {
          try {
            const probeRes = await fetch(streamUrl, {
              method: 'GET',
              headers: { Range: 'bytes=0-0' }
            });
            if (!probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              const errData = await probeRes.json().catch(() => null);
              if (activeEpisodeIndex.value !== currentEpIndex || currentStreamUrl.value !== streamUrl) return;
              if (errData?.code !== 'BYTEVC2_PROGRESSIVE') reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
              if (errData?.code === 'BYTEVC2_PROGRESSIVE' && window.Bytevc2Stream?.supported() && Number(errData.duration) > 0) {
                videoErrorMessage.value = '';
                isBuffering.value = true;
                const video = videoEl.value;
                const progressiveUrl = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=stream');
                bytevc2Session?.stop();
                bytevc2Fallback = () => {
                  if (video !== videoEl.value || currentStreamUrl.value !== streamUrl) return;
                  reportClientLog('WARN', 'ByteVC2 分片播放失败，回退至完整转换');
                  const position = video.currentTime || 0;
                  pendingResumeSec = position;
                  bytevc2Session?.stop();
                  bytevc2Session = null;
                  bytevc2Fallback = null;
                  bytevc2FallbackActive = true;
                  video.src = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=buffered');
                  video.load();
                  video.play().catch(() => {});
                };
                try {
                  bytevc2Session = window.Bytevc2Stream.start(video, progressiveUrl, Number(errData.duration), bytevc2Fallback);
                } catch (_) { bytevc2Fallback(); return; }
                video.play().catch(() => {});
              } else if (errData?.code === 'EMPTY_RESPONSE' || /返回空响应/.test(errData?.error || '')) {
                videoErrorMessage.value = '上游接口返回空响应，可能是当前设备鉴权受限；请点击右上角菜单中的“生成新的设备ID”后重试';
              } else if (errData?.code === 'DEVICE_REGISTRATION_FAILED' || /匿名播放设备注册失败|ERR_NETWORK/i.test(errData?.error || '')) {
                videoErrorMessage.value = '播放设备注册受阻（ERR_NETWORK）；请检查网络连接、代理软件（Clash/去广告规则）或 DNS 设置';
                reportClientLog('WARN', '播放器源探测提示: 设备注册受阻（ERR_NETWORK），已展示网络/代理排查指引');
              } else if (errData?.code === 'SECURITY_BLOCKED') {
                videoErrorMessage.value = '视频源地址未通过安全检查；请切换分集重试';
              } else if (errData?.code === 'UNSUPPORTED_BYTEVC2') {
                videoErrorMessage.value = '本集使用 ByteVC2 编码，当前播放器暂不支持';
              } else if (errData?.code === 'UNSUPPORTED_HEVC') {
                videoErrorMessage.value = errData.error || '当前设备不支持 HEVC (H.265) 硬件解码，且本集暂无兼容片源';
              } else if (errData?.code === 'BYTEVC2_TRANSCODER_UNAVAILABLE' || errData?.code === 'BYTEVC2_TRANSCODE_FAILED') {
                videoErrorMessage.value = errData.error || 'ByteVC2 视频转换失败，请重试';
              } else if (errData?.error) {
                videoErrorMessage.value = `${errData.error}；请检查网络或重试切换分集`;
              }
            } else if (probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
            }
          } catch (_) {
            if (activeEpisodeIndex.value === currentEpIndex && typeof navigator !== 'undefined' && navigator.onLine === false) {
              videoErrorMessage.value = '网络连接已断开，请检查网络设置后重试';
            }
          }
        }
      } else if (code === 2) {
        videoErrorMessage.value = '视频流读取中断（网络或取流异常）；请点击“重试本集”或切换分集';
      } else {
        videoErrorMessage.value = '视频加载失败，请检查网络后重试';
      }
    }

    function retryCurrentEpisode() {
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      videoErrorMessage.value = '';
      streamRefreshTick.value++;
      clearStandbyPreload();
      setActiveSlotSource(currentStreamUrl.value, { forceRecreate: true });
      nextTick(() => {
        if (videoEl.value) {
          videoEl.value.load?.();
          videoEl.value.play?.().catch(console.error);
        }
      });
    }

    // ================= 辅助工具方法 =================

    function formatTime(seconds) {
      const s = Math.floor(seconds || 0);
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }

    function markWatched(index) {
      if (!activeSeries.value) return;
      const sid = activeSeries.value.series_id;
      if (!watchedMap.value.has(sid)) {
        watchedMap.value.set(sid, new Set());
      }
      watchedMap.value.get(sid).add(index);
    }

    function isEpisodeWatched(index) {
      if (!activeSeries.value) return false;
      const set = watchedMap.value.get(activeSeries.value.series_id);
      return set ? set.has(index) : false;
    }

    function saveProgressNow(options = {}) {
      if (!activeSeries.value || !progressReady || viewMode.value !== 'theater') return;
      const immediate = options && typeof options === 'object' && 'immediate' in options
        ? Boolean(options.immediate)
        : true;
      if (isMiniMode && window.hongguoDesktop?.notifyProgress) {
        window.hongguoDesktop.notifyProgress({
          seriesId: activeSeries.value.series_id,
          seriesTitle: activeSeries.value.series_title || '',
          episodeIndex: activeEpisodeIndex.value,
          positionSec: Number(currentTime.value) || 0
        });
      }
      const curEp = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value);
      fetch('/api/progress', {
        keepalive: true,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series_id: activeSeries.value.series_id,
          series_title: activeSeries.value.series_title,
          cover: activeSeries.value.cover,
          episode_index: activeEpisodeIndex.value,
          episode_count: activeSeries.value.total || activeEpisodes.value.length || 0,
          vid: curEp?.vid || '',
          position_sec: currentTime.value,
          duration_sec: duration.value,
          watched_indexes: [...(watchedMap.value.get(activeSeries.value.series_id) || [])],
          sync_immediate: immediate,
        })
      }).then(response => { if (!response.ok) throw new Error('保存失败'); }).catch(() => notify('观看进度保存失败，请检查数据目录是否可写'));
    }

    function onImageError(e) {
      e.target.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400"><rect fill="%23222" width="100%" height="100%"/><text fill="%23777" font-size="20" font-family="sans-serif" x="50%" y="50%" text-anchor="middle">暂无封面</text></svg>';
    }

    // ================= 键盘快捷键监听与焦点管理 =================

    function keepPlayerFocus() {
      if (viewMode.value !== 'theater') return;
      const container = document.querySelector?.('.player-container');
      if (container && document.activeElement !== container) {
        container.focus?.({ preventScroll: true });
      }
    }

    function isTextEditingTarget(target) {
      if (!target) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(target.type)) return true;
      return false;
    }

    function isAnyModalOpen() {
      return Boolean(
        showDramaDetailModal.value ||
        showSeasonsModal.value ||
        activeActor.value ||
        showShortcutsModal.value ||
        showAboutModal.value ||
        showUpdateModal.value ||
        showAccountModal.value
      );
    }

    function handleKeyDown(e) {
      if (isTextEditingTarget(e.target)) return;
      if (e.target?.tagName === 'SELECT') return;

      const isEscape = e.code === 'Escape' || e.key === 'Escape';
      if (isEscape) {
        if (showDanmakuSettings.value) {
          e.preventDefault();
          showDanmakuSettings.value = false;
          resetControlsTimer();
          return;
        }
        if (showSpeedMenu.value) {
          e.preventDefault();
          showSpeedMenu.value = false;
          resetControlsTimer();
          return;
        }
        if (showAppMenu.value) {
          e.preventDefault();
          closeAppMenu();
          return;
        }
        if (showUpdateModal.value) {
          e.preventDefault();
          closeUpdateModal();
          return;
        }
        if (showAccountModal.value) {
          e.preventDefault();
          closeAccountModal();
          return;
        }
        if (showShortcutsModal.value) {
          e.preventDefault();
          closeShortcutsModal();
          return;
        }
        if (showAboutModal.value) {
          e.preventDefault();
          closeAboutModal();
          return;
        }
        if (showDramaDetailModal.value) {
          e.preventDefault();
          closeDramaDetail();
          return;
        }
        if (showSeasonsModal.value) {
          e.preventDefault();
          closeSeasonsModal();
          return;
        }
        if (activeActor.value) {
          e.preventDefault();
          closeActorDetail();
          return;
        }
      }

      if (viewMode.value === 'theater') {
        if (isAnyModalOpen()) return;
        // 避免拦截 Cmd/Ctrl/Alt 系统或浏览器组合键（如 Cmd+M/F/P/J）
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        resetControlsTimer();
        const keyLower = e.key?.toLowerCase?.() || '';
        const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar' || keyLower === 'k';
        if (isSpace) {
          e.preventDefault();
          e.target?.blur?.();
          togglePlay();
          showOSD(videoEl.value?.paused ? '已暂停' : '继续播放', videoEl.value?.paused ? 'pause' : 'play');
        } else if (e.code === 'ArrowUp' || e.code === 'PageUp' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          e.target?.blur?.();
          playPrevEpisode();
        } else if (e.code === 'ArrowDown' || e.code === 'PageDown' || e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          e.target?.blur?.();
          playNextEpisode();
        } else if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') {
          e.preventDefault();
          if (videoEl.value) {
            videoEl.value.currentTime = Math.max(0, videoEl.value.currentTime - 5);
            danmakuEngine?.seek?.();
          }
          showOSD('快退 5 秒', 'rewind');
        } else if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
          e.preventDefault();
          if (videoEl.value) {
            videoEl.value.currentTime = Math.min(duration.value, videoEl.value.currentTime + 5);
            danmakuEngine?.seek?.();
          }
          showOSD('快进 5 秒', 'forward');
        } else if (keyLower === 'm') {
          e.preventDefault();
          toggleMute();
        } else if (keyLower === 'd') {
          e.preventDefault();
          e.target?.blur?.();
          toggleDanmaku();
          showOSD(danmakuEnabled.value ? '弹幕已开启' : '弹幕已关闭', 'danmaku');
        } else if (e.key === '[' || e.code === 'BracketLeft') {
          e.preventDefault();
          e.target?.blur?.();
          stepPlaybackSpeed(-1);
        } else if (e.key === ']' || e.code === 'BracketRight') {
          e.preventDefault();
          e.target?.blur?.();
          stepPlaybackSpeed(1);
        } else if (keyLower === 'c') {
          e.preventDefault();
          e.target?.blur?.();
          toggleFitMode();
        } else if (keyLower === 'j') {
          e.preventDefault();
          e.target?.blur?.();
          sidebarOpen.value = !sidebarOpen.value;
          if (isFullscreen.value && sidebarOpen.value) clearControlsTimer();
          showOSD(sidebarOpen.value ? '显示选集侧栏' : '隐藏选集侧栏', sidebarOpen.value ? 'panel-right-open' : 'panel-right-close');
        } else if (keyLower === 'f') {
          e.preventDefault();
          e.target?.blur?.();
          toggleFullscreen();
        } else if (keyLower === 'p') {
          e.preventDefault();
          e.target?.blur?.();
          if (isMiniMode) returnToMainWindow();
          else openMiniPlayer();
        } else if (keyLower === 'h' && isMiniMode) {
          e.preventDefault();
          e.target?.blur?.();
          hideMiniPlayer();
        } else if (isEscape) {
          if (document.fullscreenElement) { document.exitFullscreen().catch(console.error); return; }
          if (Date.now() - fullscreenExitAt < 300) return;
          if (isMiniMode) closeMiniPlayer();
          else closeTheater();
        }
      }
    }

    function handleGlobalPointerDown(e) {
      if (showDanmakuSettings.value && !e.target?.closest?.('.danmaku-control')) {
        showDanmakuSettings.value = false;
        resetControlsTimer();
      }
      if (viewMode.value !== 'theater' || isAnyModalOpen()) return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
    }

    function handleGlobalFocusIn(e) {
      if (viewMode.value !== 'theater' || isAnyModalOpen()) return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      // 避免控制按钮、全屏按钮、选集方块或滑块截留焦点，保持焦点常驻在播放器主体上
      if (e.target?.tagName === 'BUTTON' || (e.target?.tagName === 'INPUT' && e.target.type === 'range') || e.target?.tagName === 'SELECT') {
        e.target.blur?.();
        keepPlayerFocus();
      }
    }

    function handleGlobalClick(e) {
      if (showSpeedMenu.value && !e.target?.closest?.('.speed-selector')) {
        showSpeedMenu.value = false;
        resetControlsTimer();
      }
      if (showAppMenu.value && !e.target?.closest?.('.header-menu-container')) {
        showAppMenu.value = false;
      }
      if (viewMode.value !== 'theater' || isAnyModalOpen()) return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
      keepPlayerFocus();
    }

    // 触底自动续载观察器（兼容剧星榜、推荐流、榜单、频道与搜索）
    let infiniteObserver = null;
    function teardownInfiniteObserver() {
      infiniteObserver?.disconnect?.();
      infiniteObserver = null;
    }
    function setupInfiniteObserver() {
      teardownInfiniteObserver();
      if (isMiniMode || viewMode.value !== 'catalog' || typeof IntersectionObserver === 'undefined') return;
      const sentinel = loadMoreSentinel.value;
      if (!sentinel) return;
      infiniteObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        if (viewMode.value !== 'catalog') return;
        const tab = currentTab.value;
        if (tab === 'actors') {
          if (actorHasMore.value && !loadingActors.value && !loadingMoreActors.value && !actorMoreError.value) {
            loadMoreActors();
          }
        } else if (tab === 'recommend') {
          if (hasMore.value && !loadingCatalog.value && !loadingMoreRecommend.value && !recommendMoreError.value) {
            loadMoreRecommend();
          }
        } else if (tab !== 'history' && tab !== 'favorites') {
          if (hasMore.value && !loadingCatalog.value && !loadingMoreCatalog.value && !catalogMoreError.value) {
            loadMoreCatalog();
          }
        }
      }, { root: mainScrollEl.value || null, rootMargin: '320px 0px' });
      infiniteObserver.observe(sentinel);
    }
    watch([loadMoreSentinel, mainScrollEl, viewMode, currentTab], setupInfiniteObserver, { flush: 'post' });

    const onPageHide = () => saveProgressNow({ immediate: true });
    const onMiniPageHide = () => {
      if (!activeSeries.value) return;
      window.hongguoDesktop?.notifyProgress?.({
        seriesId: activeSeries.value.series_id,
        seriesTitle: activeSeries.value.series_title || '',
        episodeIndex: activeEpisodeIndex.value,
        positionSec: Number(currentTime.value) || 0
      });
    };

    onMounted(() => {
      if (!isMiniMode) {
        fetchDeviceInfo();
        fetchAccountStatus({ autoSync: true });
      }
      loadPreferences();
      if (isMiniMode) {
        initMiniPlayer().catch(err => notify('小窗初始化失败: ' + err.message));
      } else {
        loadSearchHistory();
        loadContinueWatching();
        loadFavoriteIds();
        loadCatalog();
        nextTick(setupInfiniteObserver);
      }
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('click', handleGlobalClick);
      window.addEventListener('mousemove', handleWindowMouseMove);
      document.addEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.addEventListener?.('focusin', handleGlobalFocusIn);
      window.addEventListener('pagehide', onPageHide);
      if (isMiniMode) {
        // 小窗关闭前把最新进度通知给主进程，让主窗口 UI 能同步
        window.addEventListener('pagehide', onMiniPageHide);
      }
      document.addEventListener?.('fullscreenchange', fullscreenChanged);

      // 桌面宿主 IPC：小窗切换、老板键显隐、小窗返回主窗
      if (window.hongguoDesktop) {
        if (isMiniMode) {
          hostUnsubscribers.push(window.hongguoDesktop.onMiniPlay?.(handleMiniPlayRequest));
          hostUnsubscribers.push(window.hongguoDesktop.onMiniVisibility?.(handleMiniVisibility));
        } else {
          hostUnsubscribers.push(window.hongguoDesktop.onMiniState?.(active => {
            miniWindowActive.value = Boolean(active);
          }));
          const handleDramaSync = (payload, shouldResume = false) => {
            if (!payload?.seriesId) return;
            miniWindowActive.value = false;
            toastText.value = '';
            clearTimeout(toastTimer);
            const targetEp = Number(payload.episodeIndex) || 1;
            const targetPos = Number(payload.positionSec) || 0;
            if (viewMode.value === 'theater' && activeSeries.value?.series_id === payload.seriesId) {
              const ep = activeEpisodes.value.find(e => e.vid_index === targetEp);
              if (ep && ep.vid_index !== activeEpisodeIndex.value) {
                pendingResumeSec = targetPos;
                switchEpisode(ep, { autoPlay: shouldResume });
              } else if (videoEl.value) {
                if (targetPos >= 0) {
                  try { videoEl.value.currentTime = targetPos; } catch (_) {}
                  currentTime.value = targetPos;
                }
                if (shouldResume && typeof videoEl.value.play === 'function') {
                  videoEl.value.play().catch(() => {});
                }
              }
            } else {
              openTheater(
                { series_id: payload.seriesId, series_title: payload.seriesTitle || '' },
                { episodeIndex: targetEp, resumeSec: targetPos, skipSave: true }
              );
            }
          };
          // 小窗直接关闭时同步进度，主动返回主窗口时同时无缝续播
          hostUnsubscribers.push(window.hongguoDesktop.onMiniClosed?.(payload => handleDramaSync(payload, false)));
          hostUnsubscribers.push(window.hongguoDesktop.onOpenDrama?.(payload => handleDramaSync(payload, true)));
          hostUnsubscribers.push(window.hongguoDesktop.onMenuResetDevice?.(() => resetDevice()));
          hostUnsubscribers.push(window.hongguoDesktop.onMenuOpenMiniPlayer?.(() => openMiniPlayer()));
          if (window.hongguoDesktop.onUpdateState) {
            hostUnsubscribers.push(window.hongguoDesktop.onUpdateState(applyUpdateStateSnapshot));
          }
          if (window.hongguoDesktop.onOpenUpdateModal) {
            hostUnsubscribers.push(window.hongguoDesktop.onOpenUpdateModal(snapshot => {
              if (snapshot) applyUpdateStateSnapshot(snapshot);
              confirmResetBundled.value = false;
              showUpdateModal.value = true;
            }));
          }
          syncUpdateState();
        }
      }

      if (navigator.mediaSession) {
        const actions = { play: () => videoEl.value?.play(), pause: () => videoEl.value?.pause(), previoustrack: playPrevEpisode, nexttrack: playNextEpisode };
        for (const [name, handler] of Object.entries(actions)) {
          try { navigator.mediaSession.setActionHandler(name, handler); } catch (_) {}
        }
      }
      // 定时每 4 秒静默上报进度（后端对云端上报做 20 秒节流）
      progressTimer = setInterval(() => {
        if (viewMode.value === 'theater' && isPlaying.value) {
          saveProgressNow({ immediate: false });
        }
      }, 4000);
    });

    onUnmounted(() => {
      stopQrPolling();
      teardownInfiniteObserver();
      catalogAbortController?.abort();
      danmakuAbortController?.abort();
      bytevc2Session?.stop();
      stopDanmakuAnimation();
      hostUnsubscribers.splice(0).forEach(unsubscribe => { try { unsubscribe?.(); } catch (_) {} });
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('mousemove', handleWindowMouseMove);
      document.removeEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.removeEventListener?.('focusin', handleGlobalFocusIn);
      window.removeEventListener('pagehide', onPageHide);
      if (isMiniMode) window.removeEventListener('pagehide', onMiniPageHide);
      document.removeEventListener?.('fullscreenchange', fullscreenChanged);
      clearTimeout(toastTimer); clearTimeout(osdTimer);
      clearTimeout(titleCopiedTimer); clearTimeout(videoClickTimer); clearTimeout(confirmClearHistoryTimer);
      clearTimeout(miniWheelSaveTimer);
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      if (navigator.mediaSession) for (const name of ['play', 'pause', 'previoustrack', 'nexttrack']) {
        try { navigator.mediaSession.setActionHandler(name, null); } catch (_) {}
      }
      if (progressTimer) clearInterval(progressTimer);
    });

    return {
      isWindows,
      sidebarCollapsed, toggleNavSidebar, currentTabTitle,
      searchInputEl, mainScrollEl, loadMoreSentinel, episodeGridEl,
      showBackToTop, onMainScroll, scrollToTop,
      continueWatchingList, loadContinueWatching, getContinueProgressPercent,
      favoriteIds, loadFavoriteIds, isDramaFavorited, toggleCardFavorite,
      loadingMoreCatalog, catalogMoreError, loadMoreCatalog,
      activeSearchQuery, clearSearch, exitSearch,
      savePreferences, danmakuEnabled, showDanmakuSettings, danmakuRows, danmakuOpacity, danmakuSpeed, danmakuLikesPriority, toggleLikesPriority, prioritizeDanmakuItems, estimateDanmakuWidth, calculateRequiredGap, danmakuStatus, danmakuLayer, danmakuColor, toggleDanmaku, loadDanmaku,
      toastText, osdMessage, osdIcon, sidebarOpen, episodeSortDesc, toggleEpisodeSort, locateCurrentEpisode, displayedGroupEpisodes,
      isScrubbing, previewTime, previewPercent, previewTooltipLeft, showPreview,
      isFullscreen, isControlsHidden, resetControlsTimer, clearControlsTimer, setControlsHidden, handleWindowMouseMove,
      isMiniMode, miniPinned, miniProtection, miniOpacity, bossKeyHint,
      openMiniPlayer, closeMiniPlayer, hideMiniPlayer, returnToMainWindow, handleMiniWheel,
      toggleMiniProtection, cycleMiniOpacity, toggleMiniPin, cycleMiniSpeed, toggleMiniDanmaku, handleMiniVideoClick, refitMiniWindow,
      confirmClearHistory, removeHistoryCard, clearAllHistory, unfavoriteCard,
      showNextSeasonPrompt, nextSeasonCandidate, playNextSeason,
      previewSeek, seekFromSlider, startScrubbing, finishScrubbing,
      viewMode,
      currentTab,
      searchKeyword, searchHistory, showSearchHistory, updateSearchHistory, selectSearchHistory, onSearchFocusOut,
      hotTags,
      currentDramas,
      currentPage,
      loadingCatalog,
      hasMore,
      videoEl,
      activeVideoSlot,
      slotSources,
      slotKeys,
      preloadedSlotUrl,
      preloadedSlotReady,
      setVideoSlotRef,
      activeSeries,
      activeEpisodes,
      activeEpisodeIndex,
      isFavorited,
      isPlaying,
      isBuffering,
      videoErrorMessage,
      currentTime,
      duration,
      bufferedPercent,
      playedPercent,
      playbackRate, showSpeedMenu, selectSpeed, stepPlaybackSpeed,
      volume,
      isMuted,
      volumeIconId,
      videoResolution, resolutionText, resolutionTitle, hevcSupported,
      currentGroup,
      currentStreamUrl,
      nextEpisodeStreamUrl,
      episodeGroups,
      currentGroupEpisodes,
      loadCatalog,
      refreshRecommend,
      loadMoreRecommend,
      recommendMeta,
      recommendCursor,
      recommendMode,
      loadingMoreRecommend,
      recommendMoreError,
      recommendCanFallbackAnonymous,
      handleSearch,
      quickSearch,
      switchTab,
      changePage,
      goHome,
      openTheater,
      closeTheater,
      switchEpisode,
      playPrevEpisode,
      playNextEpisode,
      togglePlay,
      seekByClick,
      changeSpeed,
      changeVolume,
      toggleMute,
      toggleFullscreen,
      fitMode,
      toggleFitMode,
      handleVideoClick,
      toggleFavCurrent,
      onPlay,
      onPause,
      onCanPlay,
      onLoadedMetadata,
      onTimeUpdate,
      onEnded,
      onVideoError,
      onSlotPlay,
      onSlotPause,
      onSlotCanPlay,
      onSlotLoadedData,
      onSlotLoadedMetadata,
      onSlotTimeUpdate,
      onSlotEnded,
      onSlotWaiting,
      onSlotPlaying,
      onSlotError,
      retryCurrentEpisode,
      formatTime,
      isEpisodeWatched,
      onImageError,
      keepPlayerFocus,
      actors,
      actorPage,
      actorGender,
      actorHasMore,
      actorRankDate,
      loadingActors,
      loadingMoreActors,
      actorError,
      actorMoreError,
      loadMoreActors,
      activeActor,
      activeActorDetail,
      actorWorks,
      actorWorksOffset,
      actorWorksTotal,
      actorWorksHasMore,
      loadingActorWorks,
      loadingMoreWorks,
      actorWorksError,
      loadActorRankings,
      changeActorPage,
      switchActorGender,
      openActorDetail,
      closeActorDetail,
      loadMoreActorWorks,
      retryLoadActorWorks,
      switchToRelatedActor,
      playActorWork,
      getRankChangeClass,
      onAvatarError,
      catalogError,
      onModalTabTrap,
      onActorModalKeydown,
      showDramaDetailModal,
      openDramaDetail,
      closeDramaDetail,
      openActorFromDrama,
      onDramaModalKeydown,
      relatedSeasons,
      isCheckingSeasons,
      seriesBaseTitle,
      showSeasonsModal,
      sidebarTab,
      titleCopied,
      copyDramaTitle,
      openSeasonsModal,
      closeSeasonsModal,
      onSeasonsModalKeydown,
      selectSeason,
      searchSeriesGlobally,
      openSeasonsModalFromDetail,
      parseSeasonInfo,
      fetchRelatedSeasons,
      showAppMenu,
      showAboutModal, appVersion,
      showShortcutsModal,
      showUpdateModal,
      isDesktopUpdaterAvailable,
      updateState,
      hasUpdateBadge,
      updateMenuBadgeText,
      showUpdateBanner,
      updateStatusLabel,
      confirmResetBundled,
      formatBytes,
      openUpdateModal,
      openUpdateFromAbout,
      closeUpdateModal,
      dismissUpdateBanner,
      dismissRollbackNotice,
      triggerManualUpdateCheck,
      startUpdateDownload,
      cancelUpdateDownload,
      restartToApplyUpdate,
      skipCurrentUpdate,
      toggleAutoCheckUpdates,
      resetToBundledVersion,
      openUpdateReleasePage,
      toggleAppMenu,
      closeAppMenu,
      openAboutModal,
      closeAboutModal,
      openShortcutsModal,
      closeShortcutsModal,
      openLogDir,
      openLogFile,
      openGithubRepo,
      resetDevice,
      currentDeviceId,
      isResettingDevice,
      accountStatus,
      accountNeedsRelogin,
      accountButtonLabel,
      accountButtonTitle,
      showAccountModal,
      qrLoading,
      qrImage,
      qrToken,
      qrState,
      qrNotice,
      isSyncingAccount,
      syncModeRunning,
      formatSyncTime,
      fetchAccountStatus,
      openAccountModal,
      closeAccountModal,
      requestLoginQr,
      stopQrPolling,
      triggerAccountSync,
      logoutAccount
    };
  }
});
if (typeof window !== 'undefined') {
  window.__app = app.mount('#app');
} else {
  app.mount('#app');
}
