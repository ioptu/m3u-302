import Fastify from 'fastify';

// ==================== 配置区域 ====================
const DEFAULT_M3U_URL = "https://github.com/ioptu/migu-video/raw/refs/heads/main/migu.m3u";
const DEFAULT_REFRESH_MINUTES = 30;

function parsePositiveNumberEnv(envValue, fallbackValue) {
  if (envValue === undefined || envValue === null || String(envValue).trim() === '') {
    return fallbackValue;
  }
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallbackValue;
  }
  return parsed;
}

const M3U_URL = (process.env.M3U_URL || '').trim() || DEFAULT_M3U_URL;
const refreshIntervalMinutes = parsePositiveNumberEnv(
  process.env.REFRESH_INTERVAL_MINUTES,
  DEFAULT_REFRESH_MINUTES
);
const expireThresholdMinutes = parsePositiveNumberEnv(
  process.env.EXPIRE_THRESHOLD_MINUTES,
  refreshIntervalMinutes + 5
);

const CACHE_CONFIG = {
  INTERVAL_MS: Math.round(refreshIntervalMinutes * 60 * 1000),
  EXPIRE_THRESHOLD_MS: Math.round(expireThresholdMinutes * 60 * 1000),
  FETCH_TIMEOUT_MS: 15000,       // 单次请求网络超时：15 秒
  MAX_RETRIES: 3,                // 最大重试次数
  STALE_CHANNEL_TTL_MS: 7 * 24 * 3600 * 1000, // 频道僵尸清理阈值：7 天没在新数据里出现就删除
  CLEANUP_INTERVAL_MS: 6 * 3600 * 1000            // 清理任务运行周期：每 6 小时扫一次
};
// ==================================================

const fastify = Fastify({ logger: false });

// 全局内存状态机
let globalChannels = {};      // { [name]: url }
let channelLastSeen = {};     // { [name]: timestamp } —— 该频道最后一次出现在抓取结果里的时间
let lastFetchTime = 0;
let isFetching = false;

async function fetchWithRetryAndTimeout(url, retries, timeoutMs) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      return await response.text();
    } catch (err) {
      clearTimeout(timeoutId);
      const isTimeout = err.name === 'AbortError';
      console.warn(`⚠️ [Fetch Attempt ${attempt}/${retries}] 失败原因: ${isTimeout ? '请求超时' : err.message}`);
      if (attempt === retries) throw new Error(`已达最大重试次数，拉取彻底崩溃。末次错误: ${err.message}`);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

/**
 * 抓取并解析 M3U，采用"增量合并 + TTL 标记"策略
 */
async function fetchAndParseM3u() {
  if (isFetching) {
    console.log("⏳ 核心锁激活中：已有拉取任务在后台运行，本次请求跳过。");
    return;
  }

  isFetching = true;
  console.log(`⏳ 正在从 ${M3U_URL} 同步最新 M3U 直播源...`);

  try {
    const m3uText = await fetchWithRetryAndTimeout(
      M3U_URL,
      CACHE_CONFIG.MAX_RETRIES,
      CACHE_CONFIG.FETCH_TIMEOUT_MS
    );

    const newChannels = {};
    let currentName = null;
    const lines = m3uText.split(/\r?\n/);

    for (let line of lines) {
      line = line.trim();
      if (!line) continue;

      if (line.startsWith("#EXTINF:")) {
        const lastCommaIndex = line.lastIndexOf(',');
        if (lastCommaIndex !== -1) {
          let rawName = line.substring(lastCommaIndex + 1).trim();
          currentName = rawName.replace(/[\"\'\\]/g, "").trim();
        }
      } else if (line.startsWith("http://") || line.startsWith("https://")) {
        if (currentName) {
          newChannels[currentName] = line;
          currentName = null;
        }
      }
    }

    const newCount = Object.keys(newChannels).length;

    if (newCount > 0) {
      const now = Date.now();
      // 增量合并：新数据覆盖/新增，旧数据中未出现的频道原样保留
      for (const [name, url] of Object.entries(newChannels)) {
        globalChannels[name] = url;
        channelLastSeen[name] = now;
      }

      lastFetchTime = now;
      console.log(`✅ 同步成功！本次抓到 ${newCount} 个频道，合并后缓存共 ${Object.keys(globalChannels).length} 个频道。`);
    } else {
      console.log("⚠️ 未能解析到有效频道，保持上一版缓存不变。");
    }
  } catch (error) {
    console.error(`❌ 抓取或解析 M3U 失败: ${error.message}，保留上一版安全缓存。`);
  } finally {
    isFetching = false;
  }
}

/**
 * 清理僵尸频道：长期（超过 TTL）未在新抓取数据中出现的频道，视为真正下线，从缓存中移除
 */
function cleanupStaleChannels() {
  const now = Date.now();
  const staleNames = [];

  for (const name of Object.keys(globalChannels)) {
    const seen = channelLastSeen[name] ?? 0;
    if (now - seen > CACHE_CONFIG.STALE_CHANNEL_TTL_MS) {
      staleNames.push(name);
    }
  }

  if (staleNames.length > 0) {
    for (const name of staleNames) {
      delete globalChannels[name];
      delete channelLastSeen[name];
    }
    console.log(`🧹 清理完成：移除 ${staleNames.length} 个超过 ${CACHE_CONFIG.STALE_CHANNEL_TTL_MS / 3600000} 小时未出现的僵尸频道：[${staleNames.join(', ')}]`);
  } else {
    console.log("🧹 清理检查：无僵尸频道需要移除。");
  }
}

async function handleRedirect(request, reply) {
  const { channelName } = request.params;
  const cleanName = decodeURIComponent(channelName).replace(".m3u8", "").trim();

  const now = Date.now();
  const timePassed = now - lastFetchTime;
  const isExpired = timePassed > CACHE_CONFIG.EXPIRE_THRESHOLD_MS;

  if (isExpired && !isFetching) {
    console.warn(`[Lazy Load] 监测到缓存已过期 ${Math.round(timePassed / 1000)} 秒，正在后台启动异步同步...`);
    fetchAndParseM3u();
  }

  const realUrl = globalChannels[cleanName];
  if (realUrl) {
    return await reply.redirect(realUrl, 302);
  }

  return await reply.code(404).send({
    error: `Channel [${cleanName}] not found in memory.`
  });
}

// ==================== 路由映射区域 ====================

const getStatusData = () => ({
  status: 'healthy',
  m3u_url: M3U_URL,
  refresh_interval_minutes: refreshIntervalMinutes,
  expire_threshold_minutes: expireThresholdMinutes,
  cached_count: Object.keys(globalChannels).length,
  last_updated: lastFetchTime > 0 ? new Date(lastFetchTime).toISOString() : 'never',
  channels_list: Object.keys(globalChannels).map(name => ({
    name,
    last_seen: channelLastSeen[name] ? new Date(channelLastSeen[name]).toISOString() : 'unknown'
  }))
});

fastify.get('/', async (request, reply) => getStatusData());
fastify.get('/mgvt', async (request, reply) => getStatusData());
fastify.get('/mgvt/:channelName', async (request, reply) => await handleRedirect(request, reply));
fastify.get('/:channelName', async (request, reply) => await handleRedirect(request, reply));

// ======================================================

const start = async () => {
  try {
    console.log(`⚙️ 当前配置：刷新间隔 = ${refreshIntervalMinutes} 分钟，懒加载阈值 = ${expireThresholdMinutes} 分钟`);
    await fetchAndParseM3u();

    setInterval(fetchAndParseM3u, CACHE_CONFIG.INTERVAL_MS);
    setInterval(cleanupStaleChannels, CACHE_CONFIG.CLEANUP_INTERVAL_MS);

    const port = process.env.PORT || 8080;
    await fastify.listen({ port: parseInt(port, 10), host: '0.0.0.0' });
    console.log(`🚀 服务已在端口 ${port} 成功启动...`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
