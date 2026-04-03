// ==UserScript==
// @name         GitHub X + AI Recommendation Engine
// @namespace    http://tampermonkey.net/
// @version      18.0
// @description  持久化存储(刷新不丢失) + 120秒超长等待 + 深度算法优化
// @author       SMNET
// @match        *://github.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @connect      integrate.api.nvidia.com
// @connect      dashscope.aliyuncs.com
// @connect      api.github.com
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    const log = (tag, msg, color = "#ff4500") => {
        console.log(`%c[AI推荐][${tag}] %c${msg}`, `color: ${color}; font-weight: bold;`, "color: #333;");
    };

    const CONFIG = {
        VERSION: '18.0', // 脚本大版本升级
        AI_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        AI_MODEL: 'qwen3-max',
        AI_KEY_STORAGE: 'ai_rec_ai_key',
        GITHUB_TOKEN_STORAGE: 'ai_rec_github_token',
        KEYWORDS: ['LLM', 'DeepSeek', 'Agent', 'AI', 'Rust'],
        CACHE_TTL: 300000,   // 缓存时间缩短至 5 分钟 (Discovery Needs Freshness)
        SEARCH_CACHE_TTL: 600000, // 查询缓存 10 分钟，避免重复打 API
        AI_TIMEOUT: 18000,
        RECALL_SIZE: 500,    // 大规模打捞池，确保 50+ 页深海挖掘
        FINE_RANK_SIZE: 60, // AI 精排规模控制，保证速度优先
        AI_FIRST_BATCH_SIZE: 12,
        API_CONCURRENCY: 4, // 控制并发，避免触发 GitHub Search rate limit
        PAGE_SIZE: 10,       // 每页显示数量
        WARMUP_TARGET_PAGES: 4, // 后台预热目标页数（点击前准备多页）
        WARMUP_QUERY_BUDGET: 8, // 预热模式查询预算
        WARMUP_HARD_CAP_ITEMS: 120, // 后台预热库存上限，防止过度占用内存
        LOAD_THRESHOLD: 0.8, // 滚动到 80% 时触发加载
        HARD_MIN_STARS: 3,   // 硬门槛：低于 3 星不进入推荐池（社交白名单除外）
        LOW_STAR_MIX_LIMIT: 2, // 每 10 条最多 2 条低星探索位
        QUALITY_FLOOR: 26,   // 质量下限：低质量项目在轻排阶段淘汰
        NOVELTY_SLOT_INTERVAL: 6, // 每 6 条插入 1 个探索/上下文位，避免审美疲劳
        CHINESE_PROJECT_BONUS: 1.06, // 中文偏好时的轻量加权
        CHINESE_MIX_CAP: 0.45, // 中文友好项目占比上限，防止信息单一
        HISTORY_LIMIT: 5000, // 历史去重上限
        MIN_MATCH_THRESHOLD: 15, // 匹配度门槛 (低于 15% 不推荐)
        PERSONA_CACHE_KEY: 'ai_rec_user_persona_v2', // 深度画像持久化
        PERSONA_TTL: 86400000, // 画像缓存 24 小时
        SESSION_STATE_KEY: 'ai_rec_session_state', // 会话状态缓存 (切页秒显)
        CUSTOM_TAGS_KEY: 'user_custom_interest_tags',
        SEEN_HISTORY_KEY: 'ai_rec_seen_history_v2', // 持久化已看历史
        DISLIKE_LIST_KEY: 'ai_rec_dislike_topics',   // 负反馈屏蔽
        ALGO_WEIGHTS_KEY: 'ai_rec_algo_weights',     // 算法比例权重
        ENTRY_MODE_KEY: 'ai_rec_entry_mode',
        UI_LANG_PREF_KEY: 'ai_rec_ui_lang_pref',
        DETAIL_CACHE_KEY: 'ai_rec_repo_detail_cache',
        DETAIL_CACHE_TTL: 172800000, // 48 小时
        STEERING_MODES: {
            'default': { label: '🎯 综合精选', innovation: 1.0, freshness: 1.0, quality: 1.0 },
            'innovation': { label: '🌱 潜力新品', innovation: 2.5, freshness: 1.2, quality: 0.8 },
            'low_level': { label: '⚙️ 硬核底层', matches: ['Rust', 'C++', 'Go', 'Assembly', 'Zig'], innovation: 1.2, quality: 1.5 },
            'trending': { label: '🚀 热门趋势', innovation: 0.5, freshness: 2.0, quality: 1.5 },
            'minimalist': { label: '🧹 极简工具', maxStars: 1000, innovation: 1.5 }
        }
    };

    // 全局状态
    let userInterests = { languages: [], topics: [], starredRepoIds: new Set(), recentStarNames: [] };
    let customTags = GM_getValue(CONFIG.CUSTOM_TAGS_KEY) || ['Vector Database', 'Stable Diffusion', 'Multi-Agent'];
    let dislikeTopics = GM_getValue(CONFIG.DISLIKE_LIST_KEY) || [];
    let discoveryBuffer = [];    // 统一发现缓冲区 (X-Core Raw + AI Refined Metadata)
    let currentDisplayItems = []; // 当前 UI 渲染的列表 (用户实际看到的)
    let historyIds = []; // 顺序历史记录，用于容量控制 (持久化存储)
    let historySet = new Set(); // 快速去重集 (内存缓存)
    let isProcessing = false;   // 状态锁：防止并发请求导致的混乱
    let isAppendLoading = false; // 瀑布流加载状态 (Infinite Scroll)
    let currentRecallPhase = 'idle'; // 当前流水线阶段 (用于 UI 进度条)
    let sessionBoost = { languages: {}, topics: {} }; // 实时兴趣加成 (基于当前会话的点击/Star)
    let detailCache = GM_getValue(CONFIG.DETAIL_CACHE_KEY) || {};
    let userLangPreference = GM_getValue(CONFIG.UI_LANG_PREF_KEY) || 'auto'; // auto | zh | en
    let userWeights = GM_getValue(CONFIG.ALGO_WEIGHTS_KEY) || {
        thunderScale: 1.0,  // Thunder 引擎缩放 (关注者/社交信号)
        phoenixScale: 1.0,  // Phoenix 引擎缩放 (全网发现/发现信号)
        aiRefinerScale: 1.0, // AI-FineRefiner 影响力 (AI 评分权重)
        freshnessBias: 1.0    // 新鲜度偏置 (时间衰减强度)
    };
    let currentSteering = GM_getValue(CONFIG.ENTRY_MODE_KEY) || 'default'; // 当前意图导航模式
    let searchQueryCache = new Map(); // 内存查询缓存，避免同轮重复召回
    let lastRouteSignature = '';
    let isAiViewActive = false; // 是否已经进入 AI Recommend 视图
    let warmupTimer = null;

    // ================= 1. 深度存储管理 =================

    const HistoryManager = {
        init() {
            historyIds = GM_getValue(CONFIG.SEEN_HISTORY_KEY) || [];
            historySet = new Set(historyIds);
            log("存储", `历史记录加载完成: ${historySet.size} 条记录`);
        },
        add(id) {
            const sid = String(id);
            if (historySet.has(sid)) return;
            historyIds.push(sid);
            historySet.add(sid);
            // 容量控制: 环形缓冲区效果
            if (historyIds.length > CONFIG.HISTORY_LIMIT) {
                const oldest = historyIds.shift();
                historySet.delete(String(oldest));
            }
            GM_setValue(CONFIG.SEEN_HISTORY_KEY, historyIds);
        },
        has(id) { return historySet.has(String(id)); },
        clear() {
            historyIds = [];
            historySet.clear();
            GM_setValue(CONFIG.SEEN_HISTORY_KEY, []);
            log("存储", "已清空所有历史足迹");
        }
    };

    HistoryManager.init();

    // ================= 1. 缓存管理逻辑 =================

    function getLocalCache(key) {
        const vKey = `${key}_v${CONFIG.VERSION}`;
        const cache = GM_getValue(vKey);
        if (cache && (Date.now() - cache.time < CONFIG.CACHE_TTL)) {
            return cache.data;
        }
        return null;
    }

    function setLocalCache(key, data) {
        const vKey = `${key}_v${CONFIG.VERSION}`;
        GM_setValue(vKey, { time: Date.now(), data: data });
    }

    function safeJSONParse(text, fallback) {
        try {
            const parsed = JSON.parse(text);
            return parsed == null ? fallback : parsed;
        } catch (e) {
            return fallback;
        }
    }

    const runtimeSecrets = {
        aiKey: (GM_getValue(CONFIG.AI_KEY_STORAGE) || '').trim(),
        githubToken: (GM_getValue(CONFIG.GITHUB_TOKEN_STORAGE) || '').trim()
    };

    function openCredentialSettings() {
        const nextToken = prompt('输入 GitHub Personal Access Token (repo/public_repo):', runtimeSecrets.githubToken || '');
        if (nextToken !== null) {
            runtimeSecrets.githubToken = nextToken.trim();
            GM_setValue(CONFIG.GITHUB_TOKEN_STORAGE, runtimeSecrets.githubToken);
        }

        const nextAIKey = prompt('输入 AI API Key (DashScope/OpenAI compatible):', runtimeSecrets.aiKey || '');
        if (nextAIKey !== null) {
            runtimeSecrets.aiKey = nextAIKey.trim();
            GM_setValue(CONFIG.AI_KEY_STORAGE, runtimeSecrets.aiKey);
        }

        searchQueryCache.clear();
        sessionStorage.removeItem(CONFIG.SESSION_STATE_KEY);
        sessionStorage.removeItem('ai_rec_last_filters');
        log("配置", "凭据已更新，正在重建推荐流");
        startDiscoveryFlow(false, {
            prefetchOnly: !isAiViewActive,
            prefetchTargetItems: getWarmupTargetItems()
        });
        if (!isAiViewActive) scheduleBackgroundWarmup(1200);
    }

    function getGitHubHeaders() {
        const headers = { "Accept": "application/vnd.github.v3+json" };
        if (runtimeSecrets.githubToken) headers["Authorization"] = `token ${runtimeSecrets.githubToken}`;
        return headers;
    }

    function requestJSON(method, url, headers = {}, data = null, timeout = 15000) {
        return new Promise(resolve => {
            GM_xmlhttpRequest({
                method,
                url,
                headers,
                data,
                timeout,
                onload: r => resolve(safeJSONParse(r.responseText, {})),
                onerror: () => resolve({}),
                ontimeout: () => resolve({})
            });
        });
    }

    function requestGitHub(url) {
        return requestJSON("GET", url, getGitHubHeaders());
    }

    async function runWithConcurrency(items, worker, limit = CONFIG.API_CONCURRENCY) {
        if (!items.length) return [];
        const out = new Array(items.length);
        let cursor = 0;

        const workers = Array.from({ length: Math.min(limit, items.length) }).map(async () => {
            while (cursor < items.length) {
                const index = cursor++;
                out[index] = await worker(items[index], index);
            }
        });

        await Promise.all(workers);
        return out;
    }

    function getRouteContext() {
        const url = new URL(window.location.href);
        const pathParts = url.pathname.split('/').filter(Boolean);
        const since = url.searchParams.get('since') || 'daily';
        let pageType = 'other';

        if (pathParts[0] === 'trending') pageType = 'trending';
        else if (pathParts[0] === 'explore') pageType = 'explore';
        else if (pathParts[0] === 'topics') pageType = 'topic';
        else if (pathParts[0] === 'search' && url.searchParams.get('type') === 'repositories') pageType = 'search_repo';
        else if (pathParts.length === 0) pageType = 'home';
        else if (pathParts.length >= 2 && !pathParts[0].startsWith('settings') && !pathParts[0].startsWith('notifications')) {
            pageType = 'repo';
        }

        const lang = (pageType === 'trending' && pathParts[1]) ? pathParts[1] : (url.searchParams.get('l') || '');
        let dateFilter = '';
        const now = new Date();
        if (since === 'daily') now.setDate(now.getDate() - 2);
        else if (since === 'weekly') now.setDate(now.getDate() - 8);
        else if (since === 'monthly') now.setDate(now.getDate() - 32);
        dateFilter = `pushed:>${now.toISOString().split('T')[0]}`;

        const repoSeed = pageType === 'repo' && pathParts.length >= 2 ? `${pathParts[0]}/${pathParts[1]}` : '';
        const topicSeed = pageType === 'topic' && pathParts[1] ? pathParts[1] : '';
        const searchSeed = pageType === 'search_repo' ? (url.searchParams.get('q') || '').trim() : '';
        const contextSeed = [repoSeed, topicSeed, searchSeed].filter(Boolean).join(' ').trim();

        return {
            pageType,
            lang,
            sinceLabel: since,
            dateFilter,
            repoSeed,
            topicSeed,
            searchSeed,
            contextSeed
        };
    }

    function isSupportedRoute(ctx = getRouteContext()) {
        return ['home', 'trending', 'explore', 'topic', 'search_repo', 'repo'].includes(ctx.pageType);
    }

    function getLanguageContext() {
        const navLang = ((navigator.languages && navigator.languages[0]) || navigator.language || 'en').toLowerCase();
        const mode = userLangPreference;
        const prefersChinese = mode === 'zh' || (mode === 'auto' && navLang.startsWith('zh'));
        return { mode, navLang, prefersChinese };
    }

    function isChineseFriendlyProject(it) {
        const text = `${it.full_name || ''} ${it.description || ''}`.toLowerCase();
        const topicSet = new Set((it.topics || []).map(t => String(t).toLowerCase()));
        const hasChineseText = /[\u4e00-\u9fa5]/.test(text);
        const hasChineseTopic = ['chinese', '中文', 'zh-cn', 'cn', 'i18n-zh'].some(t => topicSet.has(t));
        const hasCnDomain = (it.homepage || '').includes('.cn');
        return hasChineseText || hasChineseTopic || hasCnDomain;
    }

    function clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    }

    function getDetailFromCache(id) {
        const entry = detailCache[String(id)];
        if (!entry) return null;
        if (Date.now() - entry.time > CONFIG.DETAIL_CACHE_TTL) {
            delete detailCache[String(id)];
            return null;
        }
        return entry.data || null;
    }

    function setDetailToCache(id, data) {
        detailCache[String(id)] = { time: Date.now(), data };
    }

    function flushDetailCache() {
        const pruned = {};
        const keys = Object.keys(detailCache).slice(-1200);
        keys.forEach(k => {
            const entry = detailCache[k];
            if (entry && Date.now() - entry.time < CONFIG.DETAIL_CACHE_TTL) {
                pruned[k] = entry;
            }
        });
        detailCache = pruned;
        GM_setValue(CONFIG.DETAIL_CACHE_KEY, detailCache);
    }

    function getFallbackUseCase(it) {
        const lang = it.language || '通用技术栈';
        const topic = (it.topics && it.topics[0]) ? it.topics[0] : '';
        if (topic) return `适合在 ${lang} + ${topic} 方向做生产验证`;
        return `适合在 ${lang} 项目中快速落地与二次开发`;
    }

    function getFallbackUseCaseEN(it) {
        const lang = it.language || 'general stack';
        const topic = (it.topics && it.topics[0]) ? it.topics[0] : '';
        if (topic) return `Good for production validation in ${lang} + ${topic}`;
        return `Good for fast adoption and extension in ${lang} projects`;
    }

    function getFallbackDetailCN(it) {
        const stars = it.stargazers_count || 0;
        const forks = it.forks_count || 0;
        const days = Math.max(1, Math.floor((Date.now() - new Date(it.pushed_at || Date.now())) / 86400000));
        const recency = days <= 7 ? '近期活跃' : days <= 30 ? '持续维护' : '维护频率一般';
        return `⭐${stars} / Fork ${forks}，${recency}，最近更新距今 ${days} 天`;
    }

    function getFallbackDetailEN(it) {
        const stars = it.stargazers_count || 0;
        const forks = it.forks_count || 0;
        const days = Math.max(1, Math.floor((Date.now() - new Date(it.pushed_at || Date.now())) / 86400000));
        const recency = days <= 7 ? 'active recently' : days <= 30 ? 'maintained steadily' : 'less frequent updates';
        return `⭐${stars} / Fork ${forks}, ${recency}, updated ${days} day(s) ago`;
    }

    function getDisplayDetail(it) {
        const langCtx = getLanguageContext();
        if (langCtx.prefersChinese) return it.detailCN || getFallbackDetailCN(it);
        return it.detailEN || getFallbackDetailEN(it);
    }

    function getDisplayUseCase(it) {
        const langCtx = getLanguageContext();
        if (langCtx.prefersChinese) return it.useCaseCN || getFallbackUseCase(it);
        return it.useCaseEN || getFallbackUseCaseEN(it);
    }

    function getReasonLabel(isAI) {
        const langCtx = getLanguageContext();
        if (langCtx.prefersChinese) return isAI ? 'AI 荐语' : '推荐理由';
        return isAI ? 'AI Insight' : 'Why Recommended';
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (char) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[char]));
    }

    function formatCompactNumber(value) {
        const num = Number(value || 0);
        if (!Number.isFinite(num)) return '0';
        if (num < 1000) return String(Math.round(num));
        if (num < 1000000) return `${(num / 1000).toFixed(num >= 10000 ? 0 : 1).replace(/\.0$/, '')}k`;
        return `${(num / 1000000).toFixed(1).replace(/\.0$/, '')}m`;
    }

    function getRelativeUpdatedLabel(dateString) {
        const langCtx = getLanguageContext();
        const days = Math.max(1, Math.floor((Date.now() - new Date(dateString || Date.now())) / 86400000));
        if (langCtx.prefersChinese) {
            if (days <= 1) return '今天更新';
            if (days < 7) return `${days} 天前更新`;
            if (days < 30) return `${Math.floor(days / 7)} 周前更新`;
            if (days < 365) return `${Math.floor(days / 30)} 个月前更新`;
            return `${Math.floor(days / 365)} 年前更新`;
        }
        if (days <= 1) return 'updated today';
        if (days < 7) return `updated ${days} days ago`;
        if (days < 30) return `updated ${Math.floor(days / 7)} weeks ago`;
        if (days < 365) return `updated ${Math.floor(days / 30)} months ago`;
        return `updated ${Math.floor(days / 365)} years ago`;
    }

    function getLanguageColor(language) {
        const palette = ['#f1e05a', '#3572A5', '#dea584', '#00ADD8', '#e34c26', '#701516', '#89e051', '#663399', '#178600', '#DA5B0B', '#3178c6', '#6e4a7e'];
        const text = String(language || 'unknown').toLowerCase();
        let hash = 0;
        for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash) + text.charCodeAt(i);
        return palette[Math.abs(hash) % palette.length];
    }

    function buildQualityProfile(it) {
        const stars = it.stargazers_count || 0;
        const forks = it.forks_count || 0;
        const watchers = it.watchers_count || 0;
        const issues = it.open_issues_count || 0;
        const days = Math.max(1, Math.floor((Date.now() - new Date(it.pushed_at || Date.now())) / 86400000));
        const starScore = clamp(Math.log10(stars + 1) * 26, 0, 100);
        const forkScore = clamp(Math.log10(forks + 1) * 24, 0, 100);
        const watchScore = clamp(Math.log10(watchers + 1) * 22, 0, 100);
        const issuePressure = issues / Math.max(1, stars);
        const issueScore = clamp(100 - issuePressure * 320, 0, 100);
        const freshnessScore = clamp(100 - days * 2.2, 8, 100);
        const qualityScore = Math.round(starScore * 0.32 + forkScore * 0.24 + watchScore * 0.14 + issueScore * 0.16 + freshnessScore * 0.14);
        return {
            days,
            issuePressure,
            qualityScore,
            freshnessScore: Math.round(freshnessScore)
        };
    }

    function decorateItemDetails(items) {
        items.forEach(it => {
            if (!it || !it.id) return;
            const cached = getDetailFromCache(it.id);
            if (cached) {
                it.detailCN = it.detailCN || cached.detailCN;
                it.useCaseCN = it.useCaseCN || cached.useCaseCN;
                it.detailEN = it.detailEN || cached.detailEN;
                it.useCaseEN = it.useCaseEN || cached.useCaseEN;
                if (!it.qualityProfile && cached.qualityProfile) it.qualityProfile = cached.qualityProfile;
                return;
            }

            const qualityProfile = buildQualityProfile(it);
            it.qualityProfile = qualityProfile;
            if (!it.detailCN) it.detailCN = getFallbackDetailCN(it);
            if (!it.useCaseCN) it.useCaseCN = getFallbackUseCase(it);
            if (!it.detailEN) it.detailEN = getFallbackDetailEN(it);
            if (!it.useCaseEN) it.useCaseEN = getFallbackUseCaseEN(it);
            setDetailToCache(it.id, {
                detailCN: it.detailCN,
                useCaseCN: it.useCaseCN,
                detailEN: it.detailEN,
                useCaseEN: it.useCaseEN,
                qualityProfile: it.qualityProfile
            });
        });
    }

    async function fetchUserProfile() {
        const cached = GM_getValue(CONFIG.PERSONA_CACHE_KEY);
        if (cached && (Date.now() - cached.time < CONFIG.PERSONA_TTL)) {
            userInterests = cached.data;
            userInterests.starredRepoIds = new Set(userInterests.starredRepoIds); // 恢复 Set
            log("画像", "已从本地存储恢复深度画像 (Skip Analyzing)...");
            return;
        }

        if (!runtimeSecrets.githubToken) {
            userInterests.languages = [...new Set([...CONFIG.KEYWORDS, ...customTags].slice(0, 5))];
            userInterests.topics = customTags.slice(0, 10);
            userInterests.starredRepoIds = new Set();
            userInterests.recentStarNames = [];
            log("画像", "未配置 GitHub Token，进入轻量画像模式");
            return;
        }

        log("画像", "正在执行深度兴趣建模 (Top 300 Stars)...");
        const fetchFn = async (url) => {
            const payload = await requestGitHub(url);
            return Array.isArray(payload) ? payload : [];
        };

        const [starred1, starred2, starred3, ownRepos] = await Promise.all([
            fetchFn(`https://api.github.com/user/starred?per_page=100&page=1`),
            fetchFn(`https://api.github.com/user/starred?per_page=100&page=2`),
            fetchFn(`https://api.github.com/user/starred?per_page=100&page=3`),
            fetchFn(`https://api.github.com/user/repos?sort=updated&per_page=30`)
        ]);

        const starred = [...starred1, ...starred2, ...starred3].filter(x => x && x.id);

        try {
            const langs = {};
            const topics = new Set();

            // 2. 处理自有仓库 (核心技术栈 - 权重可调)
            ownRepos.forEach(repo => {
                if (repo.language) langs[repo.language] = (langs[repo.language] || 0) + (userWeights.ownRepo || 1.0);
                if (repo.topics) repo.topics.forEach(t => topics.add(t));
            });

            // 3. 处理 Star 仓库 (基础兴趣 - 权重可调)
            starred.forEach(repo => {
                if (repo.language) langs[repo.language] = (langs[repo.language] || 0) + (userWeights.starRepo || 1.2);
                if (repo.topics) repo.topics.forEach(t => topics.add(t));
            });

            userInterests.languages = Object.entries(langs).sort((a, b) => b[1] - a[1]).slice(0, 5).map(x => x[0]);
            userInterests.topics = Array.from(topics).slice(0, 10);
            userInterests.starredRepoIds = new Set(starred.map(r => String(r.id)));
            userInterests.recentStarNames = starred.slice(0, 10).map(r => r.full_name);

            // 4. 话题自动填充 (Auto-Fill Custom Tags for Phoenix)
            // 从用户 Star 和仓库中提取高频话题与语言，生成更丰富的外网发现关键词
            const topicFreq = {};
            const langFreq = {};
            [...ownRepos, ...starred].forEach(repo => {
                if (repo.topics) repo.topics.forEach(t => topicFreq[t] = (topicFreq[t] || 0) + 1);
                if (repo.language) langFreq[repo.language] = (langFreq[repo.language] || 0) + 1;
            });

            // 提取前 10 个高频话题
            let topTags = Object.entries(topicFreq)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10)
                .map(x => x[0]);

            // 如果话题太少，混合高频语言进去补充画像深度
            if (topTags.length < 5) {
                const topLangs = Object.entries(langFreq)
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 5)
                    .map(x => x[0]);
                topTags = [...new Set([...topTags, ...topLangs])].slice(0, 10);
            }

            if (topTags.length > 0) {
                customTags = topTags;
                GM_setValue(CONFIG.CUSTOM_TAGS_KEY, customTags);
                log("画像", `兴趣同步成功：已自动更新发现标签为 [${customTags.join(', ')}] (共${customTags.length}个)`);
            }

            log("画像", `建模完成！核心语言: ${userInterests.languages.join('/')}`);

            // 存储画像 (Set 需要转 Array)
            const storeData = { ...userInterests, starredRepoIds: Array.from(userInterests.starredRepoIds) };
            GM_setValue(CONFIG.PERSONA_CACHE_KEY, { time: Date.now(), data: storeData });
        } catch (e) { log("画像错误", e.message); }
    }

    async function fetchSocialRecall() {
        if (!runtimeSecrets.githubToken) return [];
        log("社交", "抓取关注开发者的最新 Star...");

        const login = document.querySelector('meta[name="user-login"]')?.content;
        if (!login) return [];

        const followingRaw = await requestGitHub(`https://api.github.com/users/${login}/following?per_page=6`);
        const following = Array.isArray(followingRaw) ? followingRaw : [];
        if (!following.length) return [];

        const feeds = await runWithConcurrency(following.slice(0, 6), async (u) => {
            const starred = await requestGitHub(`https://api.github.com/users/${u.login}/starred?per_page=6`);
            return (Array.isArray(starred) ? starred : []).map(it => ({
                ...it,
                from: 'thunder',
                bucket: 'social',
                reason: 'Thunder: 来自关注开发者'
            }));
        }, 3);

        return feeds.flat();
    }

    function getUrlFilters() {
        const ctx = getRouteContext();
        return {
            lang: ctx.lang,
            dateFilter: ctx.dateFilter,
            sinceLabel: ctx.sinceLabel,
            pageType: ctx.pageType,
            contextSeed: ctx.contextSeed
        };
    }

    // ================= 2. 注入与监控 =================

    function getNavigationType() {
        const navEntry = performance.getEntriesByType('navigation')[0];
        return navEntry?.type || 'navigate';
    }

    function isAiRecommendRoute(url = new URL(window.location.href)) {
        return url.searchParams.get('ai_rec') === '1';
    }

    function buildAiRecommendUrl(ctx = getRouteContext()) {
        const langSegment = ctx.lang ? `/${encodeURIComponent(ctx.lang)}` : '';
        const target = new URL(`${window.location.origin}/trending${langSegment}`);
        target.searchParams.set('since', ctx.sinceLabel || 'daily');
        target.searchParams.set('ai_rec', '1');
        return target.toString();
    }

    function openAiRecommendRoute() {
        const targetUrl = buildAiRecommendUrl(getRouteContext());
        if (window.location.href === targetUrl || isAiRecommendRoute()) {
            switchToRecommendView();
            return;
        }
        window.location.assign(targetUrl);
    }

    function getWarmupTargetItems(ctx = getRouteContext()) {
        let pages = CONFIG.WARMUP_TARGET_PAGES;
        if (ctx.pageType === 'repo' || ctx.pageType === 'search_repo') pages = Math.max(3, pages - 1);
        if ((navigator.hardwareConcurrency || 8) <= 4) pages = Math.max(2, pages - 1);
        return Math.min(CONFIG.WARMUP_HARD_CAP_ITEMS, pages * CONFIG.PAGE_SIZE);
    }

    function scheduleBackgroundWarmup(delay = 900) {
        if (warmupTimer) clearTimeout(warmupTimer);
        warmupTimer = setTimeout(() => {
            warmupTimer = null;
            if (isAiViewActive || isProcessing) return;
            const targetItems = getWarmupTargetItems();
            if (discoveryBuffer.length >= targetItems) return;
            const isLoadMore = discoveryBuffer.length > 0;
            startDiscoveryFlow(isLoadMore, {
                prefetchOnly: true,
                prefetchTargetItems: targetItems,
                skipIfEnough: true
            });
        }, delay);
    }

    function bootstrapDiscovery(ctx) {
        const currentFilters = JSON.stringify(getUrlFilters());
        const routeSignature = `${ctx.pageType}:${ctx.contextSeed}:${ctx.lang}:${ctx.sinceLabel}`;
        const lastFilters = sessionStorage.getItem('ai_rec_last_filters');
        const isForceRefresh = getNavigationType() === 'reload';
        const cached = isForceRefresh ? null : getLocalCache('final_recommendation');
        const targetItems = getWarmupTargetItems(ctx);

        if (lastRouteSignature !== routeSignature) {
            currentDisplayItems = [];
            discoveryBuffer = [];
            lastRouteSignature = routeSignature;
            isAiViewActive = false;
        }

        if (isForceRefresh) {
            log("系统", "检测到手动刷新，启动全新打捞");
            sessionStorage.setItem('ai_rec_last_filters', currentFilters);
            startDiscoveryFlow(false, {
                prefetchOnly: !isAiViewActive,
                prefetchTargetItems: targetItems
            });
            scheduleBackgroundWarmup(1200);
        } else if (lastFilters && lastFilters !== currentFilters) {
            log("系统", "检测到过滤条件变更，刷新推荐流");
            sessionStorage.setItem('ai_rec_last_filters', currentFilters);
            startDiscoveryFlow(false, {
                prefetchOnly: !isAiViewActive,
                prefetchTargetItems: targetItems
            });
            scheduleBackgroundWarmup(1200);
        } else if (cached && discoveryBuffer.length === 0) {
            discoveryBuffer = cached;
            sessionStorage.setItem('ai_rec_last_filters', currentFilters);
            if (!isAiViewActive) scheduleBackgroundWarmup(1200);
        } else if (discoveryBuffer.length === 0 && !isProcessing) {
            sessionStorage.setItem('ai_rec_last_filters', currentFilters);
            startDiscoveryFlow(false, {
                prefetchOnly: !isAiViewActive,
                prefetchTargetItems: targetItems
            });
            scheduleBackgroundWarmup(1200);
        } else if (!isAiViewActive && discoveryBuffer.length < targetItems) {
            scheduleBackgroundWarmup(1000);
        }
    }

    function ensureFloatingEntry() {
        let fab = document.getElementById('ai-rec-fab');
        if (!fab) {
            fab = document.createElement('button');
            fab.id = 'ai-rec-fab';
            fab.className = 'btn btn-primary';
            fab.innerText = 'AI Recommend';
            fab.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:9999;padding:8px 12px;border-radius:20px;';
            document.body.appendChild(fab);
        }
        fab.onclick = () => openAiRecommendRoute();
    }

    function maintenance() {
        const ctx = getRouteContext();
        if (!isSupportedRoute(ctx)) return;
        if (!isAiRecommendRoute()) isAiViewActive = false;

        const existingTab = document.getElementById('ai-rec-tab');
        if (existingTab) existingTab.remove();

        const navContainer = document.querySelector('main div nav div.d-flex, main div nav div[class*="subnav"], .UnderlineNav-body');
        if (!navContainer) {
            ensureFloatingEntry();
            bootstrapDiscovery(ctx);
            return;
        }

        const aiTab = document.createElement('a');
        aiTab.id = 'ai-rec-tab';
        aiTab.href = '#';
        aiTab.className = navContainer.classList.contains('UnderlineNav-body')
            ? 'UnderlineNav-item js-selected-navigation-item'
            : 'js-selected-navigation-item d-inline-block py-2 py-md-3 mr-3 mr-md-4 no-underline subnav-link';

        aiTab.setAttribute('role', 'tab');
        aiTab.setAttribute('aria-selected', 'false');
        aiTab.innerHTML = 'AI Recommend ✨';
        navContainer.appendChild(aiTab);

        aiTab.onclick = (e) => {
            e.preventDefault();
            navContainer.querySelectorAll('.js-selected-navigation-item').forEach(el => {
                el.classList.remove('selected');
                el.removeAttribute('aria-current');
            });
            aiTab.classList.add('selected');
            aiTab.setAttribute('aria-current', 'page');
            openAiRecommendRoute();
        };

        if (isAiRecommendRoute()) {
            aiTab.classList.add('selected');
            aiTab.setAttribute('aria-current', 'page');
            if (!document.getElementById('ai-view') || !isAiViewActive) {
                requestAnimationFrame(() => switchToRecommendView());
            }
        }

        ensureFloatingEntry();
        bootstrapDiscovery(ctx);
    }

    /**
     * startDiscoveryFlow: 推荐系统总调度入口 (X-AI Orchestrator)
     * 协调从用户画像、多路打捞到双级排序的完整生命周期。
     */
    async function startDiscoveryFlow(isLoadMore = false, options = {}) {
        if (isProcessing) return;
        const routeContext = getRouteContext();
        if (!isSupportedRoute(routeContext)) return;
        const prefetchOnly = !!options.prefetchOnly && !isAiViewActive;
        const prefetchTargetItems = Math.max(CONFIG.PAGE_SIZE, Math.min(
            options.prefetchTargetItems || getWarmupTargetItems(routeContext),
            CONFIG.WARMUP_HARD_CAP_ITEMS
        ));
        if (options.skipIfEnough && prefetchOnly && discoveryBuffer.length >= prefetchTargetItems) return;

        isProcessing = true;
        currentRecallPhase = 'sourcing';

        try {
            if (!isLoadMore && userInterests.languages.length === 0) {
                await fetchUserProfile();
            }

            const rawCandidates = await candidateSourcing(routeContext, isLoadMore, prefetchOnly, prefetchTargetItems);
            currentRecallPhase = 'scoring';
            const coarseItems = XCoreRanker(rawCandidates, routeContext);
            const rerankedItems = diversifyRerank(coarseItems, routeContext);

            if (isLoadMore) {
                const seenIds = new Set(currentDisplayItems.map(d => String(d.id)));
                const backlog = [...discoveryBuffer, ...rerankedItems].filter(it => !seenIds.has(String(it.id)));
                const internalSeen = new Set();
                const uniqueBacklog = backlog.filter(it => {
                    const sid = String(it.id);
                    if (internalSeen.has(sid)) return false;
                    internalSeen.add(sid);
                    return true;
                });
                discoveryBuffer = diversifyRerank(XCoreRanker(uniqueBacklog, routeContext), routeContext);
                if (prefetchOnly) discoveryBuffer = discoveryBuffer.slice(0, prefetchTargetItems);
                log("X-Engine", `弹性补位成功：新增候选 ${rerankedItems.length} 项`);
            } else {
                discoveryBuffer = prefetchOnly
                    ? rerankedItems.slice(0, prefetchTargetItems)
                    : rerankedItems;
                currentDisplayItems = [];
            }
            decorateItemDetails(discoveryBuffer);
            flushDetailCache();
            setLocalCache('final_recommendation', getUniqueCombinedItems().slice(0, Math.max(50, prefetchTargetItems)));

            try {
                sessionStorage.setItem(CONFIG.SESSION_STATE_KEY, JSON.stringify({
                    discoveryBuffer,
                    currentFilters: JSON.stringify(getUrlFilters()),
                    timestamp: Date.now()
                }));
            } catch (e) { }

            updateUI();

            const topForAI = discoveryBuffer.slice(0, CONFIG.FINE_RANK_SIZE);
            if (!prefetchOnly && runtimeSecrets.aiKey && topForAI.length > 0) {
                currentRecallPhase = 'refining';
                const firstBatch = topForAI.slice(0, CONFIG.AI_FIRST_BATCH_SIZE);
                const remainingBatches = [];
                for (let i = CONFIG.AI_FIRST_BATCH_SIZE; i < topForAI.length; i += 20) {
                    remainingBatches.push(topForAI.slice(i, i + 20));
                }

                const runRefiner = async () => {
                    await AIFineRefiner(firstBatch);
                    for (const batch of remainingBatches) {
                        await new Promise(r => setTimeout(r, 1200));
                        await AIFineRefiner(batch);
                    }
                };

                runRefiner().finally(() => {
                    decorateItemDetails(discoveryBuffer);
                    flushDetailCache();
                    currentRecallPhase = 'idle';
                    updateUI();
                });
            }
        } catch (e) {
            log("X-Flow Error", e.message, "#ff0000");
        } finally {
            isProcessing = false;
            if (currentRecallPhase !== 'refining') currentRecallPhase = 'idle';
            updateUI();
            if (prefetchOnly && !isAiViewActive && discoveryBuffer.length < prefetchTargetItems) {
                scheduleBackgroundWarmup(1000);
            }
        }
    }

    /**
     * candidateSourcing: 多路召回引擎 (Sourcing Phase)
     * 根据 X-2026 规范，混合内网(Thunder)和外网(Phoenix)数据。
     */
    async function fetchSearchRepos(src) {
        const cacheKey = src.q.trim().toLowerCase();
        const hit = searchQueryCache.get(cacheKey);
        let baseItems = [];

        if (hit && (Date.now() - hit.time < CONFIG.SEARCH_CACHE_TTL)) {
            baseItems = hit.items;
        } else {
            const resp = await requestGitHub(`https://api.github.com/search/repositories?q=${encodeURIComponent(src.q)}&per_page=60`);
            baseItems = (resp.items || []).map(it => ({
                ...it,
                reason: src.reason,
                from: src.from || 'phoenix',
                bucket: src.bucket || 'general',
                localeFriendly: src.bucket === 'locale' ? true : isChineseFriendlyProject(it)
            }));
            searchQueryCache.set(cacheKey, { time: Date.now(), items: baseItems });
        }

        return baseItems.map(it => ({
            ...it,
            reason: src.reason,
            from: src.from || it.from || 'phoenix',
            bucket: src.bucket || it.bucket || 'general',
            localeFriendly: typeof it.localeFriendly === 'boolean' ? it.localeFriendly : isChineseFriendlyProject(it)
        }));
    }

    async function candidateSourcing(routeContext = getRouteContext(), isLoadMore = false, prefetchOnly = false, prefetchTargetItems = CONFIG.PAGE_SIZE * CONFIG.WARMUP_TARGET_PAGES) {
        log("X-Sourcing", "多路召回启动: Thunder + Persona + Context + Trend");
        const thunderPromise = fetchSocialRecall();
        const langCtx = getLanguageContext();

        const queries = [];
        const dedupeQuery = new Set();
        const addQuery = (q, reason, from = 'phoenix', bucket = 'general') => {
            const text = q.replace(/\s+/g, ' ').trim();
            if (!text || dedupeQuery.has(text)) return;
            dedupeQuery.add(text);
            queries.push({ q: text, reason, from, bucket });
        };

        const langFilter = routeContext.lang ? `language:${routeContext.lang}` : '';
        const freshnessFilter = routeContext.dateFilter;
        const baseFilter = `${langFilter} ${freshnessFilter}`.trim();

        userInterests.languages.slice(0, isLoadMore ? 2 : 3).forEach(l => {
            addQuery(`language:${l} ${freshnessFilter} stars:>40 sort:updated`, `Phoenix: 画像语言(${l})`, 'phoenix', 'persona');
            addQuery(`language:${l} stars:>120 sort:stars`, `Phoenix: 经典精选(${l})`, 'phoenix', 'persona');
        });

        customTags.slice(0, isLoadMore ? 2 : 4).forEach(tag => {
            addQuery(`${tag} ${baseFilter} stars:>30 sort:updated`, `Phoenix: 兴趣标签(${tag})`, 'phoenix', 'persona');
        });

        if (routeContext.searchSeed) {
            addQuery(`${routeContext.searchSeed} ${freshnessFilter} stars:>15 sort:updated`, 'Context: 搜索增强', 'context', 'query');
        }
        if (routeContext.topicSeed) {
            addQuery(`topic:${routeContext.topicSeed} ${freshnessFilter} stars:>20 sort:updated`, `Context: Topic(${routeContext.topicSeed})`, 'context', 'query');
        }
        if (routeContext.repoSeed) {
            const repoTokens = routeContext.repoSeed.split('/')[1].replace(/[-_.]/g, ' ');
            const repoLangFilter = routeContext.lang || userInterests.languages[0] || '';
            addQuery(`${repoTokens} ${freshnessFilter} stars:>10 sort:updated`, `Context: 仓库相似(${routeContext.repoSeed})`, 'context', 'repo');
            addQuery(`${repoTokens} ${repoLangFilter ? `language:${repoLangFilter}` : ''} stars:>10 sort:stars`, `Context: 生态扩展(${routeContext.repoSeed})`, 'context', 'repo');
        }

        addQuery(`stars:>800 ${freshnessFilter} sort:updated`, 'Trend: 全局动量', 'explore', 'trend');
        if (!isLoadMore) addQuery(`stars:>3000 sort:stars`, 'Trend: 头部高质量', 'explore', 'trend');
        addQuery(`${CONFIG.KEYWORDS.slice(0, 3).join(' OR ')} ${freshnessFilter} stars:>30 sort:updated`, 'Explore: 技术趋势拓展', 'explore', 'explore');

        if (langCtx.prefersChinese) {
            addQuery(`topic:chinese ${baseFilter} stars:>20 sort:updated`, 'Locale: 中文友好项目', 'locale', 'locale');
            addQuery(`中文 文档 ${freshnessFilter} stars:>20 sort:updated`, 'Locale: 中文文档优先', 'locale', 'locale');
        }

        const workingQueries = prefetchOnly ? queries.slice(0, CONFIG.WARMUP_QUERY_BUDGET) : queries;
        const phoenixItems = await runWithConcurrency(
            workingQueries,
            fetchSearchRepos,
            prefetchOnly ? Math.max(2, CONFIG.API_CONCURRENCY - 1) : CONFIG.API_CONCURRENCY
        );
        const thunderResults = await thunderPromise;
        const allCandidates = [
            ...thunderResults.map(it => ({ ...it, localeFriendly: isChineseFriendlyProject(it) })),
            ...phoenixItems.flat()
        ];

        const seen = new Set();
        const filtered = [];
        allCandidates.forEach(it => {
            const sid = String(it.id);
            if (!sid || seen.has(sid) || HistoryManager.has(sid) || userInterests.starredRepoIds.has(sid)) return;
            seen.add(sid);

            const topicSet = new Set((it.topics || []).map(t => String(t).toLowerCase()));
            const blocked = dislikeTopics.some(d => {
                const k = String(d).toLowerCase();
                return (it.language && it.language.toLowerCase() === k) || topicSet.has(k);
            });
            if (!blocked) filtered.push(it);
        });

        if (prefetchOnly) return filtered.slice(0, Math.min(CONFIG.WARMUP_HARD_CAP_ITEMS, prefetchTargetItems * 3));
        return filtered.slice(0, CONFIG.RECALL_SIZE * (isLoadMore ? 2 : 4));
    }

    /**
     * XCoreRanker: X 开源算法仿真引擎 (Scoring Proxy)
     * 遵循 X.com (Twitter) 开源推荐算法规范，通过社交关系和参与度矩阵进行初始排名。
     */
    function XCoreRanker(items, routeContext = getRouteContext()) {
        const now = new Date();
        const cfg = userWeights;
        const langCtx = getLanguageContext();

        return items.filter(it => {
            const starCount = it.stargazers_count || 0;
            const desc = it.description || "";

            // 1. 社交白名单 (Thunder 引擎项目优先放行)
            if (it.from === 'thunder') return true;

            // 结构化排除：归档、禁用、低星 fork 直接过滤
            if (it.archived || it.disabled) return false;
            if (it.fork && starCount < 80) return false;

            // 2. 硬门槛：默认不推荐 0~2 Star 项目（避免低质刷屏）
            if (it.from !== 'thunder' && starCount < CONFIG.HARD_MIN_STARS) return false;

            // 3. 极低 Star (1-30) 严选 - 外部发现必须有一定积累或强匹配
            if (starCount < 30 && ['phoenix', 'explore'].includes(it.from)) {
                const inInnovationMode = currentSteering === 'innovation';
                const hasStrongAI = (it.aiScore && it.aiScore > 70) || (it.summary && it.summary.length > 10);

                if (inInnovationMode || hasStrongAI) {
                    // 允许低星，但必须有基础背景或 AI 强烈推荐
                    if (starCount < 3 && !hasStrongAI) return false;
                } else {
                    // 普通模式下，30星以下必须命中画像且描述优秀
                    const userLangSet = new Set(userInterests.languages);
                    const matchesLang = it.language && userLangSet.has(it.language);
                    if (!matchesLang || desc.length < 50) return false;
                }
            }

            // 4. 彻底排除描述缺失的项目
            if (desc.length < 15) return false;

            return true;
        }).map(it => {
            const starCount = it.stargazers_count || 0;
            const hoursOld = (now - new Date(it.pushed_at)) / (3600000);

            // X-Standard 指数级热度信号 (Log-based Popularity)
            const logStars = Math.log10(it.stargazers_count + 1);
            const logForks = Math.log10(it.forks_count + 1);

            // 基于幂次定律的时间衰减 (Freshness Decay)
            // 适度提升新鲜度敏感度：给“非明星”项目一个在早期通过速度突围的机会
            const recencyCoeff = 1 / Math.pow((hoursOld / 24) + 1, 0.3 * cfg.freshnessBias);

            // 来源混合权重 (Thunder/Phoenix Blending)
            let blendMultiplier = (it.from === 'thunder') ? (1.5 * cfg.thunderScale) : (1.0 * cfg.phoenixScale);

            // 实时画像偏置 (Persona & Session Bias)
            if (userInterests.languages.includes(it.language)) blendMultiplier *= 1.3;
            if (it.language && sessionBoost.languages[it.language]) {
                blendMultiplier *= (1 + sessionBoost.languages[it.language] * 0.5); // 点击带来的实时提升
            }

            // 最终得分 = 参与度矩阵 * 新鲜度 * 兴趣对齐 + 轻微随机扰动
            const jitter = Math.random() * 2;
            let engagementScore = (logStars * 20 + logForks * 22) * recencyCoeff * blendMultiplier + jitter;

            // 路由语境加成：当前页面上下文命中的项目获得额外 boost
            if (routeContext.lang && it.language && it.language.toLowerCase() === routeContext.lang.toLowerCase()) engagementScore *= 1.15;
            if (routeContext.topicSeed && it.topics && it.topics.includes(routeContext.topicSeed)) engagementScore *= 1.12;
            if (routeContext.contextSeed && `${it.full_name} ${it.description || ''}`.toLowerCase().includes(routeContext.contextSeed.toLowerCase())) engagementScore *= 1.08;
            if (langCtx.prefersChinese && it.localeFriendly) engagementScore *= CONFIG.CHINESE_PROJECT_BONUS;

            // ================= 2026.5 Steering Logic =================
            const steer = CONFIG.STEERING_MODES[currentSteering] || CONFIG.STEERING_MODES['default'];

            // 潜力新品偏置 (Innovation Bias: 倾向于低 Star 但有潜力的)
            if (steer.innovation > 1.0) {
                const scarcityBonus = Math.max(1, 10 - logStars); // Star 越少奖励越高
                engagementScore *= (1 + (steer.innovation - 1) * (scarcityBonus / 10));
            }

            // 硬核底层偏置 (Low Level Stack Bias)
            if (steer.matches && steer.matches.includes(it.language)) {
                engagementScore *= steer.quality || 1.2;
            }

            // 极简工具偏置 (Max Star Constraint)
            if (steer.maxStars && it.stargazers_count > steer.maxStars) {
                engagementScore *= 0.1; // 大幅降权
            }
            // =========================================================

            // 0-Star 及 极低 Star 项目额外软惩罚 (指数级衰减)
            if (starCount < 5) engagementScore *= 0.3; // 1-4 Star 项目降权到 30%
            else if (starCount < 20) engagementScore *= 0.6; // 5-19 Star 项目降权到 60%

            const qualityProfile = buildQualityProfile(it);
            engagementScore = engagementScore * 0.74 + qualityProfile.qualityScore * 0.26;

            return {
                ...it,
                xScore: Math.max(1, Math.min(99, engagementScore)), // 规格化分数
                qualityProfile,
                details: {
                    pop: Math.round(logStars * 15 + logForks * 30),
                    fresh: recencyCoeff.toFixed(2),
                    bonus: blendMultiplier.toFixed(2),
                    quality: qualityProfile.qualityScore
                }
            };
        }).filter(it => {
            if (it.xScore < CONFIG.MIN_MATCH_THRESHOLD) return false;
            if (it.from !== 'thunder' && (it.qualityProfile?.qualityScore || 0) < CONFIG.QUALITY_FLOOR) return false;
            return true;
        }) // 终极过滤：匹配度与质量双重达标才推
            .sort((a, b) => b.xScore - a.xScore).slice(0, CONFIG.RECALL_SIZE);
    }

    function diversifyRerank(items, routeContext = getRouteContext()) {
        if (!items.length) return items;
        const pool = [...items];
        const selected = [];
        const sourceCounts = {};
        const langCounts = {};
        const langCtx = getLanguageContext();
        let localeFriendlyCount = 0;
        const maxLen = Math.min(items.length, CONFIG.RECALL_SIZE);

        while (selected.length < maxLen && pool.length > 0) {
            let bestIdx = 0;
            let bestScore = -Infinity;
            const inspectLimit = Math.min(pool.length, 120);
            const nextPos = selected.length + 1;
            const needNoveltySlot = nextPos % CONFIG.NOVELTY_SLOT_INTERVAL === 0;

            for (let i = 0; i < inspectLimit; i++) {
                const it = pool[i];
                const source = it.from || 'phoenix';
                const lang = it.language || 'Unknown';
                const sourceRatio = (sourceCounts[source] || 0) / Math.max(1, selected.length);
                const langRatio = (langCounts[lang] || 0) / Math.max(1, selected.length);
                const localeRatio = localeFriendlyCount / Math.max(1, selected.length);
                const localeCap = langCtx.prefersChinese ? CONFIG.CHINESE_MIX_CAP : 0.25;

                let adjusted = it.xScore || 0;
                if (sourceRatio > 0.45) adjusted -= 12;
                if (langRatio > 0.35) adjusted -= 7;
                if (source === 'explore') adjusted += 3;
                if (source === 'thunder') adjusted += 2;
                if (it.bucket === 'repo' || it.bucket === 'query') adjusted += 2;
                if (routeContext.lang && it.language === routeContext.lang) adjusted += 2;
                if ((it.stargazers_count || 0) < 20) adjusted -= 5;
                if ((it.qualityProfile?.qualityScore || 0) < CONFIG.QUALITY_FLOOR + 6) adjusted -= 3;
                if (it.localeFriendly && selected.length >= 8 && localeRatio > localeCap) adjusted -= 9;

                if (needNoveltySlot) {
                    if (['context', 'explore'].includes(source)) adjusted += 7;
                    if (source === 'phoenix') adjusted -= 2;
                    if ((it.stargazers_count || 0) < 10) adjusted -= 8;
                }

                if (adjusted > bestScore) {
                    bestScore = adjusted;
                    bestIdx = i;
                }
            }

            const picked = pool.splice(bestIdx, 1)[0];
            const source = picked.from || 'phoenix';
            const lang = picked.language || 'Unknown';
            sourceCounts[source] = (sourceCounts[source] || 0) + 1;
            langCounts[lang] = (langCounts[lang] || 0) + 1;
            if (picked.localeFriendly) localeFriendlyCount += 1;
            selected.push(picked);
        }

        return selected;
    }

    /**
     * AIFineRefiner: AI 深度对齐精排器 (LLM Reflection Layer)
     * 利用大模型对 X-Core 产生的前 150 项进行深层语义审计和推荐语生成。
     */
    async function AIFineRefiner(items) {
        if (!runtimeSecrets.aiKey || !items.length) return;
        log("精排", `正在请求 AI 进行深度兴趣匹配 (${CONFIG.AI_TIMEOUT / 1000}秒超时)...`);
        const langCtx = getLanguageContext();
        const commentRequirement = langCtx.prefersChinese
            ? '给 18 字以内中文推荐理由(comment)，必须含“为什么适合当前用户”'
            : 'Provide concise English reason in <=18 words (comment), and explain why it fits this user';

        const prompt = `你是推荐系统的精排层，只输出 JSON。
用户画像语言: ${userInterests.languages.join(',') || 'N/A'}
用户画像主题: ${userInterests.topics.slice(0, 4).join(',') || 'N/A'}
近期 star: ${userInterests.recentStarNames.slice(0, 5).join(', ') || 'N/A'}

任务:
1) 对每个项目给 0-100 匹配分(ai_score)
2) ${commentRequirement}
3) 只返回 JSON 数组: [{"id":123,"ai_score":88,"comment":"..."}]

项目列表:
${items.map(it => `ID:${it.id}|${it.full_name}|lang:${it.language || 'N/A'}|desc:${(it.description || '').slice(0, 110)}`).join('\n')}`;

        // 打印完整 Prompt
        console.groupCollapsed("%c[AI-Refiner Prompt]", "color: #2ecc71; font-weight: bold;");
        console.log(prompt);
        console.groupEnd();

        return new Promise(resolve => {
            const startTime = Date.now();
            GM_xmlhttpRequest({
                method: "POST",
                url: CONFIG.AI_BASE_URL,
                timeout: CONFIG.AI_TIMEOUT,
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${runtimeSecrets.aiKey}` },
                data: JSON.stringify({
                    model: CONFIG.AI_MODEL,
                    messages: [{ role: "user", content: prompt }],
                    temperature: 0.2
                }),
                onload: (res) => {
                    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                    log("AI响应", `耗时 ${elapsed}s`, "#4b0082");
                    try {
                        const aiResp = safeJSONParse(res.responseText, {});
                        let content = aiResp?.choices?.[0]?.message?.content || '[]';
                        const jsonMatch = content.match(/\[\s*\{.*\}\s*\]/s);
                        if (jsonMatch) content = jsonMatch[0];

                        const aiScores = safeJSONParse(content, []);
                        const aiMap = new Map((Array.isArray(aiScores) ? aiScores : []).map(s => [
                            String(s.id),
                            { score: Number(s.ai_score ?? s.s ?? 0), comment: String(s.comment ?? s.c ?? '') }
                        ]));

                        // 1. 更新内部数据 (Update internal records with high-fidelity scores)
                        const aiBlend = Math.min(0.85, Math.max(0.2, 0.35 + userWeights.aiRefinerScale * 0.25));
                        discoveryBuffer.forEach(it => {
                            const sid = String(it.id);
                            if (aiMap.has(sid)) {
                                const s = aiMap.get(sid);
                                it.aiScore = Math.max(0, Math.min(100, s.score || 0));
                                it.summary = s.comment ? "AI: " + s.comment : it.summary;
                                it.xScore = (it.aiScore * aiBlend) + (it.xScore * (1 - aiBlend));
                            }
                        });

                        // 2. 局部重排：仅对“尚未展示”的项目进行排序，防止 UI 跳动
                        discoveryBuffer = diversifyRerank(discoveryBuffer.sort((a, b) => (b.xScore || 0) - (a.xScore || 0)));

                        // 3. 存入持久化缓存
                        setLocalCache('final_recommendation', getUniqueCombinedItems().slice(0, 50));

                        // 4. 全量重排：如果用户还在第一页/第二页，尝试刷新整个列表以对齐 AI 结果
                        // 但为了避免 UI 跳动，我们仅在 currentDisplayItems 较少时执行
                        if (currentDisplayItems.length <= CONFIG.PAGE_SIZE * 2) {
                            currentDisplayItems = getUniqueCombinedItems().slice(0, currentDisplayItems.length);
                        }

                        updateExistingItems(getUniqueCombinedItems());
                    } catch (e) { log("解析错误", e.message); }
                    resolve();
                },
                onerror: () => resolve(),
                ontimeout: () => {
                    log("超时", "AI 服务器未响应，请稍后刷新重试。");
                    resolve();
                }
            });
        });
    }

    // ================= 3. UI 渲染 =================

    function getUniqueCombinedItems() {
        const items = discoveryBuffer;
        const lowStarBuffer = items.filter(it => {
            const stars = it.stargazers_count || 0;
            return stars >= CONFIG.HARD_MIN_STARS && stars < 40;
        });
        const highStarBuffer = items.filter(it => (it.stargazers_count || 0) >= 40);

        const mixed = [];
        let lowPtr = 0, highPtr = 0;

        // 每屏 10 个项目，低星探索位严格受限，避免“低星刷屏”。
        while (mixed.length < items.length) {
            // 每 10 个为一周期
            const cycleStart = mixed.length;
            let lowCountInCycle = 0;

            for (let i = 0; i < 10; i++) {
                // 低星配额没满，且低星得分足够接近高星时才放行
                if (lowCountInCycle < CONFIG.LOW_STAR_MIX_LIMIT && lowPtr < lowStarBuffer.length &&
                    (highPtr >= highStarBuffer.length || lowStarBuffer[lowPtr].xScore > highStarBuffer[highPtr].xScore - 10)) {
                    mixed.push(lowStarBuffer[lowPtr++]);
                    lowCountInCycle++;
                } else if (highPtr < highStarBuffer.length) {
                    mixed.push(highStarBuffer[highPtr++]);
                } else if (lowPtr < lowStarBuffer.length) {
                    // 高星用完了，才放低星
                    mixed.push(lowStarBuffer[lowPtr++]);
                }
                if (mixed.length >= items.length) break;
            }
        }
        return mixed;
    }

    /**
     * switchToRecommendView: 视图切换中枢
     * 隐藏 GitHub Trending 原生元素，开辟 AI Recommend 专属视图空间。
     */
    function ensureAiRecommendStyles() {
        if (document.getElementById('ai-rec-style')) return;
        const style = document.createElement('style');
        style.id = 'ai-rec-style';
        style.textContent = `
            #ai-rec-host,
            #ai-view {
                background: var(--bgColor-default, #fff);
            }
            #ai-view .ai-rec-shell {
                background: var(--bgColor-default, #fff);
            }
            #ai-view .ai-rec-header-shell {
                padding: 24px;
                border-bottom: 1px solid var(--borderColor-default, #d0d7de);
                background:
                    radial-gradient(circle at top left, rgba(9, 105, 218, 0.10), transparent 38%),
                    linear-gradient(180deg, rgba(246, 248, 250, 0.96) 0%, rgba(255, 255, 255, 1) 100%);
            }
            #ai-view .ai-rec-kicker {
                margin: 0 0 8px;
                font-size: 11px;
                font-weight: 700;
                letter-spacing: 0.12em;
                text-transform: uppercase;
                color: var(--fgColor-accent, #0969da);
            }
            #ai-view .ai-rec-title {
                margin: 0;
                font-size: 28px;
                line-height: 1.2;
                font-weight: 600;
                color: var(--fgColor-default, #1f2328);
            }
            #ai-view .ai-rec-subtitle {
                margin: 10px 0 0;
                max-width: 780px;
                font-size: 14px;
                line-height: 1.6;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-toolbar,
            #ai-view .ai-rec-status,
            #ai-view .ai-rec-tags {
                display: flex;
                align-items: center;
                gap: 10px;
                flex-wrap: wrap;
                margin-top: 16px;
            }
            #ai-view .ai-rec-toolbar {
                justify-content: space-between;
            }
            #ai-view .ai-rec-controls,
            #ai-view .ai-rec-steering {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
            }
            #ai-view .ai-rec-pill {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                min-height: 28px;
                padding: 0 10px;
                border: 1px solid var(--borderColor-default, #d0d7de);
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.92);
                font-size: 12px;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-tag-list {
                display: flex;
                gap: 6px;
                flex-wrap: wrap;
            }
            #ai-view .ai-rec-muted-label {
                font-size: 12px;
                font-weight: 600;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-meta-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                flex-wrap: wrap;
                margin-top: 14px;
                font-size: 12px;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-advanced {
                padding: 16px 24px 24px;
                border-top: 1px solid var(--borderColor-default, #d0d7de);
                background: linear-gradient(180deg, rgba(246, 248, 250, 0.72), rgba(255, 255, 255, 1));
            }
            #ai-view .ai-rec-advanced .Box {
                border-style: solid !important;
            }
            #ai-view .steering-chip {
                border-radius: 999px !important;
            }
            #ai-view .ai-item {
                position: relative;
                padding: 24px;
                transition: background-color 160ms ease;
            }
            #ai-view .ai-item:hover {
                background: rgba(246, 248, 250, 0.9);
            }
            #ai-view .ai-item-grid {
                display: grid;
                grid-template-columns: minmax(0, 1fr) 260px;
                gap: 24px;
                align-items: start;
            }
            #ai-view .ai-item-header {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
                padding-right: 36px;
            }
            #ai-view .ai-item-title {
                margin: 0;
                font-size: 20px;
                line-height: 1.3;
                font-weight: 600;
            }
            #ai-view .ai-item-title a {
                color: var(--fgColor-accent, #0969da);
                text-decoration: none;
            }
            #ai-view .ai-item-title a:hover {
                text-decoration: underline;
            }
            #ai-view .ai-item-desc {
                margin: 12px 0 14px;
                max-width: 920px;
                font-size: 14px;
                line-height: 1.6;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-item-meta {
                display: flex;
                align-items: center;
                gap: 16px;
                flex-wrap: wrap;
                font-size: 12px;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-item-meta a {
                color: inherit;
                text-decoration: none;
            }
            #ai-view .ai-item-meta a:hover {
                color: var(--fgColor-default, #1f2328);
            }
            #ai-view .ai-item-lang {
                display: inline-flex;
                align-items: center;
                gap: 6px;
            }
            #ai-view .ai-item-lang-dot {
                width: 12px;
                height: 12px;
                border-radius: 999px;
                border: 1px solid rgba(31, 35, 40, 0.08);
                flex: none;
            }
            #ai-view .ai-item-side {
                display: flex;
                flex-direction: column;
                gap: 12px;
            }
            #ai-view .ai-item-score {
                display: flex;
                align-items: baseline;
                gap: 10px;
                padding: 14px 16px;
                border: 1px solid var(--borderColor-default, #d0d7de);
                border-radius: 12px;
                background: #fff;
            }
            #ai-view .ai-item-score-label {
                font-size: 12px;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-item-score-value {
                font-size: 30px;
                line-height: 1;
                font-weight: 700;
                color: var(--fgColor-default, #1f2328);
            }
            #ai-view .ai-item-reason {
                padding: 14px 16px;
                border-radius: 12px;
                border: 1px solid var(--borderColor-default, #d0d7de);
                background: #fff;
            }
            #ai-view .ai-item-reason.is-ai {
                background: rgba(46, 160, 67, 0.08);
                border-color: rgba(46, 160, 67, 0.32);
            }
            #ai-view .ai-item-reason.is-x {
                background: rgba(191, 135, 0, 0.08);
                border-color: rgba(191, 135, 0, 0.26);
            }
            #ai-view .ai-item-reason-label {
                margin-bottom: 6px;
                font-size: 11px;
                font-weight: 700;
                letter-spacing: 0.08em;
                text-transform: uppercase;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-item-reason-body,
            #ai-view .ai-item-usecase {
                font-size: 13px;
                line-height: 1.55;
                color: var(--fgColor-default, #1f2328);
            }
            #ai-view .ai-item-dismiss {
                position: absolute;
                top: 18px;
                right: 18px;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-state {
                padding: 32px 24px;
                text-align: center;
                color: var(--fgColor-muted, #59636e);
            }
            #ai-view .ai-rec-footer {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                flex-wrap: wrap;
                padding: 16px 24px;
                border-top: 1px solid var(--borderColor-default, #d0d7de);
                background: var(--bgColor-default, #fff);
            }
            #ai-view .ai-rec-footer-main {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
            }
            #ai-view #ai-loading-sentinel {
                min-height: 80px;
                border-top: 1px solid var(--borderColor-muted, #d8dee4);
                background: rgba(246, 248, 250, 0.6);
            }
            @media (max-width: 1012px) {
                #ai-view .ai-item-grid {
                    grid-template-columns: 1fr;
                    gap: 16px;
                }
                #ai-view .ai-item-side {
                    display: grid;
                    grid-template-columns: repeat(2, minmax(0, 1fr));
                }
            }
            @media (max-width: 767px) {
                #ai-view .ai-rec-header-shell,
                #ai-view .ai-item,
                #ai-view .ai-rec-advanced,
                #ai-view .ai-rec-footer {
                    padding-left: 16px;
                    padding-right: 16px;
                }
                #ai-view .ai-rec-title {
                    font-size: 24px;
                }
                #ai-view .ai-item-title {
                    font-size: 18px;
                }
                #ai-view .ai-item-side {
                    grid-template-columns: 1fr;
                }
                #ai-view .ai-rec-toolbar {
                    align-items: flex-start;
                }
            }
        `;
        document.head.appendChild(style);
    }

    function switchToRecommendView() {
        isAiViewActive = true;
        if (warmupTimer) {
            clearTimeout(warmupTimer);
            warmupTimer = null;
        }
        const main = document.querySelector('main');
        if (!main) return;
        const routeContext = getRouteContext();
        ensureAiRecommendStyles();

        function pickPrimaryBoxHost() {
            const candidates = Array.from(document.querySelectorAll('main .Box'));
            if (!candidates.length) return null;

            let best = null;
            let bestScore = -1;
            candidates.forEach(el => {
                const rect = el.getBoundingClientRect();
                if (rect.width < 420 || rect.height < 220) return;
                const rowCount = el.querySelectorAll('.Box-row').length;
                const linkCount = el.querySelectorAll('a[href*="/"]').length;
                const score = (rowCount * 8) + Math.min(20, linkCount) + (rect.width / 100);
                if (score > bestScore) {
                    bestScore = score;
                    best = el;
                }
            });
            return best;
        }

        let syntheticHost = !['home', 'trending', 'explore'].includes(routeContext.pageType);
        let box = syntheticHost ? null : pickPrimaryBoxHost();
        if (!box) {
            syntheticHost = true;
            box = document.getElementById('ai-rec-host');
            if (!box) {
                box = document.createElement('section');
                box.id = 'ai-rec-host';
                box.className = 'Box mt-3';
                main.prepend(box);
            }
        }
        box.classList.add('ai-rec-host-box');

        if (!syntheticHost) {
            Array.from(box.children).forEach(child => { if (child.id !== 'ai-view') child.style.display = 'none'; });
        }

        if (routeContext.pageType !== 'trending') {
            const cleanupSelectors = ['.subnav-links', '.subnav-search-context', 'nav.subnav'];
            cleanupSelectors.forEach(sel => {
                document.querySelectorAll(sel).forEach(el => el.style.setProperty('display', 'none', 'important'));
            });

            const header = document.querySelector('main .blankslate h1, main h1');
            if (header) {
                header.innerText = 'AI Recommend';
                const subtext = header.nextElementSibling;
                if (subtext && subtext.tagName === 'P') {
                    subtext.innerText = 'Personalized repositories in a GitHub Trending style feed.';
                }
            }
        }

        let aiView = document.getElementById('ai-view');
        if (!aiView || aiView.parentElement !== box) {
            if (syntheticHost) box.innerHTML = '';
            aiView = document.createElement('div');
            aiView.id = 'ai-view';
            box.appendChild(aiView);
        }
        aiView.style.display = 'block';

        // 4. 秒开逻辑 (Zero-Latency Restore)
        const sessionState = sessionStorage.getItem(CONFIG.SESSION_STATE_KEY);
        if (sessionState && currentDisplayItems.length === 0) {
            try {
                const state = JSON.parse(sessionState);
                const filtersMatch = state.currentFilters === JSON.stringify(getUrlFilters());
                // 如果过滤器匹配且数据新鲜(1小时内)且有数据，则立即恢复 UI
                if (state.discoveryBuffer && state.discoveryBuffer.length > 0 && filtersMatch && (Date.now() - state.timestamp < 3600000)) {
                    discoveryBuffer = state.discoveryBuffer;
                    log("系统", "已秒开：从会话缓存中瞬间恢复推荐列表");
                    updateUI();
                }
            } catch (e) { }
        }

        // 如果是空的，触发初始化渲染
        if (aiView.innerHTML === '') {
            currentDisplayItems = [];
            updateUI();
            if (discoveryBuffer.length === 0 && !isProcessing) {
                const targetItems = getWarmupTargetItems(routeContext);
                startDiscoveryFlow(false, { prefetchOnly: false, prefetchTargetItems: targetItems });
            }
        }
    }

    function updateUI() {
        const view = document.getElementById('ai-view');
        if (!view) return;

        const combinedData = getUniqueCombinedItems();

        if (currentDisplayItems.length === 0 && combinedData.length > 0) {
            // 补齐逻辑：确保第一屏必须满 10 条 (除非全网真的没数据了)
            currentDisplayItems = combinedData.slice(0, Math.max(CONFIG.PAGE_SIZE, 10));
            renderList(view, true);
        } else if (combinedData.length > 0) {
            updateExistingItems(combinedData);
        } else if (isProcessing) {
            view.innerHTML = `<div class="ai-rec-state"><span class="AnimatedEllipsis"></span> 正在生成你的趋势流...</div>`;
        } else {
            view.innerHTML = `<div class="ai-rec-state">当前暂无推荐，正在重建候选池...</div>`;
        }
    }

    function renderList(container, isInit = false) {
        if (isInit) {
            container.innerHTML = `
                <div class="ai-rec-shell">
                    <div id="ai-list-header"></div>
                    <div id="ai-items-container"></div>
                    <div id="ai-loading-sentinel" class="p-3 text-center color-fg-muted f6">
                        <div id="sentinel-content">向下滚动发现更多项目</div>
                    </div>
                    <div class="ai-rec-footer">
                        <div class="ai-rec-footer-main">
                            <button id="btn-next-batch" class="btn btn-primary btn-sm">换一批</button>
                            <button id="btn-clear-history" class="btn btn-sm btn-danger">清空历史足迹</button>
                            <button id="btn-clear-cache" class="btn btn-sm">重置算法权重</button>
                        </div>
                        <div class="f6 color-fg-muted">保留 Trending 的阅读结构，但按你的图谱做重排</div>
                    </div>
                </div>
            `;
            renderHeader(document.getElementById('ai-list-header'));
            setupInfiniteScroll();
        }

        const itemsContainer = document.getElementById('ai-items-container');
        if (!itemsContainer) return;

        const startIdx = itemsContainer.children.length;
        const newItems = currentDisplayItems.slice(startIdx);

        newItems.forEach(it => {
            // 终极 DOM 判重：确保同一 ID 的项目在 UI 中永不出现两次 (哪怕数据流由于竞争产生了重复)
            if (document.querySelector(`.ai-item[data-id="${it.id}"]`)) return;

            const html = createItemHtml(it);
            itemsContainer.insertAdjacentHTML('beforeend', html);
            HistoryManager.add(it.id);
        });

        attachItemEvents();
        const header = document.getElementById('ai-list-header');
        if (header) renderHeader(header);
    }

    function renderHeader(headerEl) {
        const isColdStart = userInterests.languages.length === 0;
        const routeContext = getRouteContext();
        const langCtx = getLanguageContext();
        const hasGitHubToken = !!runtimeSecrets.githubToken;
        const hasAIKey = !!runtimeSecrets.aiKey;
        const sourceStats = currentDisplayItems.reduce((acc, it) => {
            let key = '其他';
            if (it.from === 'thunder') key = '社交';
            else if (it.from === 'context') key = '上下文';
            else if (it.from === 'explore') key = '探索';
            else if (it.bucket === 'persona') key = '画像';
            else if (it.reason?.includes('趋势') || it.bucket === 'trend') key = '趋势';
            acc[key] = (acc[key] || 0) + 1;
            return acc;
        }, {});

        const statsHtml = Object.entries(sourceStats).length
            ? Object.entries(sourceStats).map(([n, c]) => `<span class="Label Label--secondary">${escapeHtml(n)} ${c}</span>`).join('')
            : '<span class="Label Label--secondary">等待首屏数据</span>';
        const title = langCtx.prefersChinese ? '为你生成的仓库趋势流' : 'A trend feed tuned to your graph';
        const subtitle = langCtx.prefersChinese
            ? '保留 GitHub Trending 的阅读节奏，用你的 Star、关注关系和当前上下文重排仓库列表。'
            : 'Keeps the GitHub Trending reading rhythm, but reranks repositories with your stars, follows, and current context.';
        const tagsHtml = customTags
            .map(tag => `<span class="Label Label--secondary">${escapeHtml(tag)}</span>`)
            .join('');

        headerEl.innerHTML = `
            <div class="ai-rec-header-shell">
                <p class="ai-rec-kicker">AI Recommend</p>
                <h2 class="ai-rec-title">${title}</h2>
                <p class="ai-rec-subtitle">${subtitle}</p>

                <div class="ai-rec-status">
                    <span class="ai-rec-pill">${escapeHtml(routeContext.pageType)}</span>
                    <span class="ai-rec-pill">${langCtx.prefersChinese ? '中文偏好' : 'English Mode'}</span>
                    <span class="ai-rec-pill">GitHub ${hasGitHubToken ? 'On' : 'Off'}</span>
                    <span class="ai-rec-pill">AI ${hasAIKey ? 'On' : 'Off'}</span>
                    ${isColdStart ? '<span class="ai-rec-pill">冷启动模式</span>' : ''}
                </div>

                <div class="ai-rec-toolbar">
                    <div class="ai-rec-steering" id="steering-chips-container">
                        ${Object.entries(CONFIG.STEERING_MODES).map(([id, cfg]) => `
                            <button class="btn btn-sm steering-chip ${currentSteering === id ? 'btn-primary' : 'btn-outline'}" data-id="${id}" title="${escapeHtml(cfg.label)}">
                                ${escapeHtml(cfg.label.split(' ')[1] || cfg.label)}
                            </button>
                        `).join('')}
                    </div>
                    <div class="ai-rec-controls">
                        <select id="lang-pref-select" style="height: 32px; border: 1px solid #d0d7de; border-radius: 6px; padding: 0 10px; background: white;">
                            <option value="auto" ${userLangPreference === 'auto' ? 'selected' : ''}>语言: Auto</option>
                            <option value="zh" ${userLangPreference === 'zh' ? 'selected' : ''}>语言: 中文</option>
                            <option value="en" ${userLangPreference === 'en' ? 'selected' : ''}>Language: English</option>
                        </select>
                        <button id="btn-credentials" class="btn btn-sm">凭据设置</button>
                        <button id="btn-open-algo" class="btn btn-sm btn-outline">算法面板</button>
                        <button id="btn-toggle-advanced" class="btn btn-sm btn-link color-fg-muted" style="text-decoration: none;">查看分布 & 调优 ▾</button>
                    </div>
                </div>

                <div class="ai-rec-tags">
                    <span class="ai-rec-muted-label">精选标签</span>
                    <div class="ai-rec-tag-list">${tagsHtml}</div>
                    <button id="btn-edit-tags" class="btn-link">修改</button>
                </div>

                <div class="ai-rec-meta-row">
                    <div><b>本屏构成:</b> ${statsHtml}</div>
                    <div>${langCtx.prefersChinese ? '直接跳到了 Trending 壳层，阅读体验会更接近 GitHub 原生页面。' : 'This route uses the native Trending shell for a more GitHub-like reading experience.'}</div>
                </div>
            </div>
            <div id="advanced-meta-panel" class="ai-rec-advanced d-none">
                <div class="d-flex flex-items-center mb-2"><b>本屏构成:</b> ${statsHtml}</div>
                <div id="algo-panel" class="Box p-3" style="background: #f6f8fa;">
                    <h4 class="f5 mb-2">X-AI Engine Tuning (X-Core Scorer)</h4>
                    <p class="f6 color-fg-muted">Aligns with xai-org/x-algorithm Jan 2026 open-source spec.</p>
                    <div class="mb-2">Thunder Scale (Following): <input type="range" id="w-thunder" min="0" max="2" step="0.1" value="${userWeights.thunderScale}" style="vertical-align: middle;"> <span id="v-thunder">${userWeights.thunderScale}</span></div>
                    <div class="mb-2">Phoenix Scale (Discovery): <input type="range" id="w-phoenix" min="0" max="2" step="0.1" value="${userWeights.phoenixScale}" style="vertical-align: middle;"> <span id="v-phoenix">${userWeights.phoenixScale}</span></div>
                    <div class="mb-2">AI-Refiner Impact: <input type="range" id="w-heavy" min="0" max="2" step="0.1" value="${userWeights.aiRefinerScale}" style="vertical-align: middle;"> <span id="v-heavy">${userWeights.aiRefinerScale}</span></div>
                    <div class="mb-2">Freshness Bias (Decay): <input type="range" id="w-fresh" min="0" max="3" step="0.1" value="${userWeights.freshnessBias}" style="vertical-align: middle;"> <span id="v-fresh">${userWeights.freshnessBias}</span></div>
                    <hr class="my-2">
                    <div class="text-right mt-2"><button id="btn-save-algo" class="btn btn-primary btn-sm">Confirm X-Engine Settings</button></div>
                </div>
            </div>
        `;

        // 事件绑定
        document.getElementById('btn-edit-tags').onclick = () => {
            const tags = prompt("输入您的兴趣标签 (英文逗号分隔):", customTags.join(','));
            if (tags) {
                customTags = tags.split(',').map(t => t.trim());
                GM_setValue(CONFIG.CUSTOM_TAGS_KEY, customTags);
                location.reload();
            }
        };

        document.getElementById('btn-credentials').onclick = () => {
            openCredentialSettings();
        };

        document.getElementById('lang-pref-select').onchange = (e) => {
            userLangPreference = e.target.value;
            GM_setValue(CONFIG.UI_LANG_PREF_KEY, userLangPreference);
            const ctx = getRouteContext();
            discoveryBuffer = diversifyRerank(XCoreRanker(discoveryBuffer, ctx), ctx);
            decorateItemDetails(discoveryBuffer);
            const container = document.getElementById('ai-items-container');
            if (container) container.innerHTML = '';
            currentDisplayItems = [];
            updateUI();
        };

        const algoPanel = document.getElementById('advanced-meta-panel');
        document.getElementById('btn-toggle-advanced').onclick = (e) => {
            const isHidden = algoPanel.classList.toggle('d-none');
            e.target.innerText = isHidden ? '查看分布 & 调优 ▾' : '收起面板 ▴';
        };
        document.getElementById('btn-open-algo').onclick = () => {
            algoPanel.classList.remove('d-none');
            const toggleBtn = document.getElementById('btn-toggle-advanced');
            if (toggleBtn) toggleBtn.innerText = '收起面板 ▴';
        };

        // 滑动预览
        // Initialize Sliders
        const updateVal = (id, target) => {
            const el = document.getElementById(id);
            if (el) el.oninput = (e) => {
                document.getElementById(target).innerText = e.target.value;
            };
        };
        updateVal('w-thunder', 'v-thunder');
        updateVal('w-phoenix', 'v-phoenix');
        updateVal('w-heavy', 'v-heavy');
        updateVal('w-fresh', 'v-fresh');

        document.getElementById('btn-save-algo').onclick = () => {
            userWeights = {
                thunderScale: parseFloat(document.getElementById('w-thunder').value),
                phoenixScale: parseFloat(document.getElementById('w-phoenix').value),
                aiRefinerScale: parseFloat(document.getElementById('w-heavy').value),
                freshnessBias: parseFloat(document.getElementById('w-fresh').value)
            };
            GM_setValue(CONFIG.ALGO_WEIGHTS_KEY, userWeights);
            log("系统", "X-2026 算法权重已更新，正在重载发现流...");
            startDiscoveryFlow();
        };
    }

    function createItemHtml(it) {
        const langCtx = getLanguageContext();
        const matchPercent = Math.round(it.aiScore || it.xScore);
        const isAI = !!it.summary;
        const reasonLabel = getReasonLabel(isAI);
        const detailLine = getDisplayDetail(it);
        const useCaseLine = getDisplayUseCase(it);
        const qualityScore = it.qualityProfile?.qualityScore || it.details?.quality || 0;
        const qualityLabel = langCtx.prefersChinese ? '质量分' : 'Quality';
        const useCaseLabel = langCtx.prefersChinese ? '适用' : 'Use case';
        const matchLabel = langCtx.prefersChinese ? '匹配度' : 'Match';
        const starsLabel = langCtx.prefersChinese ? 'Stars' : 'Stars';
        const forksLabel = langCtx.prefersChinese ? 'Forks' : 'Forks';
        const localeTag = it.localeFriendly ? '<span class="Label Label--secondary">Locale</span>' : '';
        const safeFullName = escapeHtml(it.full_name);
        const safeLanguage = escapeHtml(it.language || 'Markdown');
        const safeDescription = escapeHtml(it.description || '');
        const safeReason = escapeHtml(it.summary || it.reason || '');
        const safeUseCase = escapeHtml(useCaseLine);
        const safeDetail = escapeHtml(detailLine);
        const safeUpdated = escapeHtml(getRelativeUpdatedLabel(it.pushed_at));
        const languageColor = getLanguageColor(it.language);
        return `
        <article class="Box-row ai-item" data-id="${it.id}">
            <button class="btn-link ai-item-dismiss btn-dislike" data-topic="${escapeHtml(it.language || '')}" title="不感兴趣">✖</button>
            <div class="ai-item-grid">
                <div class="ai-item-main">
                    <div class="ai-item-header">
                        <h3 class="ai-item-title"><a href="${it.html_url}" target="_blank" rel="noreferrer">${safeFullName}</a></h3>
                        <span class="Label Label--secondary">${safeLanguage}</span>
                        ${localeTag}
                        ${userInterests.starredRepoIds.has(String(it.id)) ? '<span class="Label Label--attention">★ Starred</span>' : ''}
                    </div>
                    <p class="ai-item-desc">${safeDescription}</p>
                    <div class="ai-item-meta">
                        <span class="ai-item-lang"><span class="ai-item-lang-dot" style="background:${languageColor};"></span>${safeLanguage}</span>
                        <a href="${it.html_url}/stargazers" target="_blank" rel="noreferrer">★ ${starsLabel} ${formatCompactNumber(it.stargazers_count)}</a>
                        <a href="${it.html_url}/network/members" target="_blank" rel="noreferrer">⑂ ${forksLabel} ${formatCompactNumber(it.forks_count)}</a>
                        <span>${safeUpdated}</span>
                        <span><b>${qualityLabel}:</b> ${qualityScore}</span>
                        <span title="${safeDetail}">${safeDetail}</span>
                    </div>
                </div>
                <aside class="ai-item-side">
                    <div class="ai-item-score" title="算法详情: [热度 +${it.details?.pop || 0}] x [新鲜度 ${it.details?.fresh || 1}] x [画像加成 ${it.details?.bonus || 1}]">
                        <span class="ai-item-score-label">${matchLabel}</span>
                        <strong class="ai-item-score-value">${matchPercent}%</strong>
                    </div>
                    <div class="ai-item-reason ${isAI ? 'is-ai' : 'is-x'}">
                        <div class="ai-item-reason-label">${escapeHtml(reasonLabel)}</div>
                        <div class="ai-item-reason-body">${safeReason}</div>
                    </div>
                    <div class="ai-item-usecase"><b>${useCaseLabel}:</b> ${safeUseCase}</div>
                </div>
            </div>
        </article>`;
    }

    function setupInfiniteScroll() {
        const sentinel = document.getElementById('ai-loading-sentinel');
        if (!sentinel) return;

        const observer = new IntersectionObserver(async (entries) => {
            if (entries[0].isIntersecting && !isAppendLoading) {
                const sentinelContent = document.getElementById('sentinel-content');
                if (sentinelContent) sentinelContent.innerHTML = '<span class="AnimatedEllipsis"></span> 架构师正在打捞深海项目...';

                isAppendLoading = true;
                const combinedData = getUniqueCombinedItems();
                const currentLen = currentDisplayItems.length;

                if (currentLen < combinedData.length) {
                    currentDisplayItems = combinedData.slice(0, currentLen + CONFIG.PAGE_SIZE);
                    renderList(document.getElementById('ai-view'));

                    // 核心优化：超提前预判 (Proactive Deep Sourcing)
                    // 当用户看到储备的一半时，就立刻启动后台补给
                    const remaining = combinedData.length - currentDisplayItems.length;
                    if (remaining < (CONFIG.PAGE_SIZE * 4) && !isProcessing) {
                        log("系统", `预判储备偏低(${remaining}), 启动后台补给...`);
                        startDiscoveryFlow(true);
                    }
                } else if (!isProcessing) {
                    log("流加载", "候选池耗尽，后台补充中...");
                    startDiscoveryFlow(true).then(() => {
                        const updatedData = getUniqueCombinedItems();
                        currentDisplayItems = updatedData.slice(0, currentLen + CONFIG.PAGE_SIZE);
                        renderList(document.getElementById('ai-view'));
                    });
                    if (sentinelContent) sentinelContent.innerText = '后台补充中，稍后自动续播';
                    isAppendLoading = false;
                    return;
                }

                if (sentinelContent) sentinelContent.innerText = '向下滚动发现更多项目';
                isAppendLoading = false;
            }
        }, { threshold: 0.1 });
        observer.observe(sentinel);
    }

    function recordInteraction(it, weight = 0.2) {
        if (it.language) {
            sessionBoost.languages[it.language] = (sessionBoost.languages[it.language] || 0) + weight;
        }
        if (it.topics) {
            it.topics.forEach(t => {
                sessionBoost.topics[t] = (sessionBoost.topics[t] || 0) + (weight * 0.5);
            });
        }
        log("算法", `实时兴趣捕获: ${it.language || '未知'} 加成已提升至 ${(1 + (sessionBoost.languages[it.language] || 0)).toFixed(1)}x`);

        // 实时对 discoveryBuffer 进行一轮重排，确保下一页刷出的更准 (X-Standard Score)
        const routeContext = getRouteContext();
        discoveryBuffer = diversifyRerank(XCoreRanker(discoveryBuffer, routeContext), routeContext);
    }

    function attachItemEvents() {
        // 监听标题点击 (CTR 信号)
        document.querySelectorAll('.ai-item a').forEach(link => {
            link.onclick = (e) => {
                const id = e.target.closest('.ai-item').getAttribute('data-id');
                const it = [...currentDisplayItems, ...discoveryBuffer].find(x => x.id == id);
                if (it) recordInteraction(it, 0.3); // 点击给予 0.3 的权重加成
            };
        });

        document.querySelectorAll('.btn-dislike').forEach(btn => {
            btn.onclick = (e) => {
                const topic = e.target.getAttribute('data-topic');
                const row = e.target.closest('.ai-item');
                if (topic && !dislikeTopics.includes(topic)) {
                    dislikeTopics.push(topic);
                    GM_setValue(CONFIG.DISLIKE_LIST_KEY, dislikeTopics);
                    log("负反馈", `已屏蔽相关内容: ${topic}`);
                }
                row.style.opacity = '0.3';
                row.style.pointerEvents = 'none';
                e.target.innerText = '已屏蔽';
            };
        });

        const clearHistoryBtn = document.getElementById('btn-clear-history');
        if (clearHistoryBtn) clearHistoryBtn.onclick = () => {
            if (confirm("确定要清空所有已看记录吗？")) {
                HistoryManager.clear();
                // 同时清理所有推荐缓存，确保刷新后不会显示老数据
                sessionStorage.removeItem(CONFIG.SESSION_STATE_KEY);
                sessionStorage.removeItem('ai_rec_last_filters');
                GM_deleteValue(`final_recommendation_v${CONFIG.VERSION}`);
                // 清空内存中的数据
                discoveryBuffer = [];
                currentDisplayItems = [];
                location.reload();
            }
        };

        const clearCacheBtn = document.getElementById('btn-clear-cache');
        if (clearCacheBtn) clearCacheBtn.onclick = () => {
            GM_deleteValue(CONFIG.ALGO_WEIGHTS_KEY);
            location.reload();
        };

        const nextBatchBtn = document.getElementById('btn-next-batch');
        if (nextBatchBtn) nextBatchBtn.onclick = () => {
            log("手动", "用户手动触发换一批...");
            // 立即清理所有数据缓存及 UI 状态，防止旧数据残留导致的“伪刷”
            const container = document.getElementById('ai-items-container');
            if (container) container.innerHTML = '';

            currentDisplayItems = [];
            discoveryBuffer = [];

            // 重要：清理会话持久化，防止 startDiscoveryFlow 还没跑完
            // 某些 UI 触发逻辑又把旧的 sessionStorage 数据给拉了回来。
            sessionStorage.removeItem(CONFIG.SESSION_STATE_KEY);

            updateUI(); // 触发 Loading 状态展示
            startDiscoveryFlow(false); // 启动全新打捞
        };

        // 意图导航点击 (Real-time Steering)
        document.querySelectorAll('.steering-chip').forEach(btn => {
            btn.onclick = (e) => {
                const modeId = e.target.getAttribute('data-id');
                if (modeId === currentSteering) return;

                log("算法", `意图切换: ${CONFIG.STEERING_MODES[modeId].label}`);
                currentSteering = modeId;
                GM_setValue(CONFIG.ENTRY_MODE_KEY, currentSteering);

                // 1. 更新按钮状态
                document.querySelectorAll('.steering-chip').forEach(b => {
                    b.classList.remove('btn-primary');
                    b.classList.add('btn-outline');
                });
                e.target.classList.remove('btn-outline');
                e.target.classList.add('btn-primary');

                // 2. 实时重排缓冲区数据 (Zero-latency)
                const routeContext = getRouteContext();
                discoveryBuffer = diversifyRerank(XCoreRanker(discoveryBuffer, routeContext), routeContext);

                // 3. 立即刷新 UI
                const container = document.getElementById('ai-items-container');
                if (container) container.innerHTML = '';
                currentDisplayItems = [];
                updateUI();
            };
        });
    }

    function updateExistingItems(allData) {
        allData.forEach(it => {
            const row = document.querySelector(`.ai-item[data-id="${it.id}"]`);
            if (row && it.aiScore) {
                const scoreEl = row.querySelector('.ai-item-score-value');
                const reasonEl = row.querySelector('.ai-item-reason');
                const reasonLabelEl = row.querySelector('.ai-item-reason-label');
                const reasonBodyEl = row.querySelector('.ai-item-reason-body');
                const reasonLabel = getReasonLabel(true);
                if (scoreEl) scoreEl.innerText = `${it.aiScore}%`;
                if (reasonEl) {
                    reasonEl.classList.remove('is-x');
                    reasonEl.classList.add('is-ai');
                }
                if (reasonLabelEl) reasonLabelEl.innerText = reasonLabel;
                if (reasonBodyEl) {
                    reasonBodyEl.innerText = it.summary || '';
                }
            }
        });
    }

    function enhancedMaintenance() {
        // 开始初始循环检查，确保 DOM 加载后立即执行
        maintenance();
        document.addEventListener('turbo:load', () => maintenance());
        window.addEventListener('popstate', () => setTimeout(() => maintenance(), 100));

        // 使用 MutationObserver 监听 DOM 变化（处理 GitHub SPA 导航）
        const observer = new MutationObserver(() => {
            const aiTab = document.getElementById('ai-rec-tab');
            if (!aiTab) {
                maintenance();
            } else {
                // 确保它在容器的最末尾
                const parent = aiTab.parentElement;
                if (parent && parent.lastElementChild !== aiTab) {
                    parent.appendChild(aiTab);
                }
            }
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true
        });

        // 定期心跳检查作为兜底
        setInterval(() => {
            const aiTab = document.getElementById('ai-rec-tab');
            if (!aiTab) maintenance();
        }, 5000);
    }

    function detectNativeStar() {
        // 监听全局点击，捕获 GitHub 原生的 Star 按钮动作
        document.addEventListener('click', (e) => {
            const starBtn = e.target.closest('.starred-button, .starring-container button');
            if (starBtn) {
                // 尝试获取仓库信息
                const repoRow = e.target.closest('.Box-row, .ai-item');
                if (repoRow) {
                    const id = repoRow.getAttribute('data-id');
                    const it = [...currentDisplayItems, ...discoveryBuffer].find(x => x.id == id);
                    if (it) {
                        log("算法", "捕获到 Star 动作，正在大幅提升相关权重...");
                        userInterests.starredRepoIds.add(String(id)); // 同步到内存中，防止后续 UI 刷新丢失标签
                        recordInteraction(it, 1.0); // Star 给予 1.0 的最高权重加成
                    }
                }
            }
        });
    }

    // 启动维护与预热
    enhancedMaintenance();
    detectNativeStar();

    // 预热召回: 在后台静默初始化
    if (isSupportedRoute(getRouteContext()) && !getLocalCache('final_recommendation')) {
        setTimeout(() => startDiscoveryFlow(false, {
            prefetchOnly: true,
            prefetchTargetItems: getWarmupTargetItems()
        }), 900);
        setTimeout(() => scheduleBackgroundWarmup(800), 2200);
    }
})();
