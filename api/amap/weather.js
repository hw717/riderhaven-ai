// Vercel Serverless Function: 对应本地 server.py 的 GET /api/amap/weather
// 支持通过 adcode、经纬度 (lng, lat) 或 city/address 实时调用高德天气实况 API (/v3/weather/weatherInfo)

function maskKey(k) {
  return k && k.length >= 8 ? `${k.slice(0, 4)}****${k.slice(-4)}` : "****";
}

function computeFeelsLike(tempC, windpowerStr, humidityPct = 45) {
  const wp = String(windpowerStr || "≤3");
  const nums = wp.match(/\d+/g);
  let level = nums ? Number(nums[nums.length - 1]) : 3;
  if (wp.includes("≤3") || wp.includes("<=3")) level = 2.5;
  const mapMs = { 0: 0.2, 1: 1.0, 2: 2.5, 2.5: 3.6, 3: 4.4, 4: 6.7, 5: 9.3, 6: 12.3, 7: 15.5, 8: 18.9 };
  const vMs = mapMs[level] ?? (level < 3 ? 3.6 : Math.min(22, level * 2.1));
  const vKmh = vMs * 3.6;
  const feels = tempC <= 10 && vKmh >= 4.8
    ? 13.12 + 0.6215 * tempC - 11.37 * vKmh ** 0.16 + 0.3965 * tempC * vKmh ** 0.16
    : tempC + 0.33 * ((humidityPct / 100) * 6.105 * Math.exp((17.27 * tempC) / (237.7 + tempC))) - 0.7 * vMs - 4.0;
  return { feelsLike: Number(feels.toFixed(1)), windLevel: level };
}

async function amapGet(endpoint, params, apiKey, traces, note) {
  const safeParams = { ...params, key: maskKey(apiKey) };
  if (!apiKey) {
    traces.push({ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint, note, params: safeParams, http_status: 0, ok: false, returned_items: 0, latency_ms: 0, error: "AMAP_WEB_SERVICE_KEY 未配置" });
    return { data: {}, ok: false };
  }
  const qs = new URLSearchParams({ ...params, key: apiKey }).toString();
  const t0 = Date.now();
  let status = 0;
  let ok = false;
  let count = 0;
  let err = "";
  let data = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(`https://restapi.amap.com${endpoint}?${qs}`, { headers: { "User-Agent": "RiderHavenAI-Vercel/1.0" } });
      status = resp.status;
      data = await resp.json();
      ok = data.status === "1";
      for (const k of ["lives", "pois", "geocodes", "districts", "regeocode"]) {
        if (k in data) {
          count = Array.isArray(data[k]) ? data[k].length : data[k] ? 1 : 0;
          break;
        }
      }
      if (!ok) err = String(data.info || "");
      if (!ok && (err.includes("CUQPS") || err.includes("QPS")) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 420 * (attempt + 1)));
        continue;
      }
      break;
    } catch (e) {
      err = String(e?.message || e);
      if (attempt < 2) continue;
    }
  }
  traces.push({ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint, note, params: safeParams, http_status: status, ok, returned_items: count, latency_ms: Date.now() - t0, error: err });
  return { data, ok };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store"); // 禁止 CDN/浏览器缓存旧天气，确保按地点与时间实时刷新
  const apiKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const traces = [];
  const q = req.query || {};
  let adcode = String(q.adcode || "").trim();
  const city = String(q.city || "").trim();
  const address = String(q.address || "").trim();
  const lng = q.lng != null && q.lng !== "" ? Number(q.lng) : NaN;
  const lat = q.lat != null && q.lat !== "" ? Number(q.lat) : NaN;

  // 1. 若无 adcode 但有经纬度，先通过高德逆地理编码获取精确区县 adcode
  if (!adcode && Number.isFinite(lng) && Number.isFinite(lat)) {
    const { data, ok } = await amapGet(
      "/v3/geocode/regeo",
      { location: `${lng.toFixed(6)},${lat.toFixed(6)}`, extensions: "base" },
      apiKey,
      traces,
      "逆地理编码解析实时天气区县"
    );
    if (ok && data.regeocode?.addressComponent?.adcode) {
      adcode = String(data.regeocode.addressComponent.adcode);
    }
  }

  // 2. 若仍无 adcode 但有地址或城市，通过高德地标/行政区检索解析 adcode
  if (!adcode && (address || city)) {
    if (address) {
      const cleanAddr = address.replace(/(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|跑单)+$/, "").trim() || address;
      const addrHasOtherCity = city && /(?:市|省|自治区|特别行政区)/.test(cleanAddr) && !cleanAddr.includes(city);
      const { data, ok } = await amapGet(
        "/v3/place/text",
        {
          keywords: cleanAddr,
          city: addrHasOtherCity ? "" : city,
          citylimit: city && !addrHasOtherCity ? "true" : "false", // 限定在所选城市内查地标，避免改城市后仍匹配旧城市地址
          offset: "1",
          page: "1",
          extensions: "all",
        },
        apiKey,
        traces,
        `解析地点天气区县:${city}${cleanAddr}`
      );
      if (ok && data.pois?.length) {
        adcode = String(data.pois[0].adcode || "");
      }
    }
    if (!adcode && city) {
      const { data, ok } = await amapGet(
        "/v3/config/district",
        { keywords: city, subdistrict: "0" },
        apiKey,
        traces,
        `解析城市行政区编码:${city}`
      );
      if (ok && data.districts?.length) {
        adcode = String(data.districts[0].adcode || "");
      }
    }
  }

  const targetAdcode = adcode || "110000";
  const { data: wData, ok: wOk } = await amapGet(
    "/v3/weather/weatherInfo",
    { city: targetAdcode, extensions: "base" },
    apiKey,
    traces,
    `高德实时天气:${targetAdcode}`
  );

  if (wOk && wData.lives?.length) {
    const w = { ...wData.lives[0] };
    const tempNum = Number(w.temperature ?? 15);
    const humNum = Number(w.humidity ?? 45);
    const { feelsLike, windLevel } = computeFeelsLike(
      Number.isFinite(tempNum) ? tempNum : 15,
      w.windpower,
      Number.isFinite(humNum) ? humNum : 45
    );
    const isRainSnow = ["雨", "雪", "雹", "沙", "暴"].some((k) => String(w.weather || "").includes(k));
    const severeWeather = isRainSnow || tempNum <= 2 || feelsLike <= 0 || tempNum >= 34 || windLevel >= 5;
    w.feels_like = feelsLike;
    w.severe_alert = severeWeather;
    w.weather_tip = isRainSnow
      ? "雨雪天，已优先找室内避雨歇脚点"
      : tempNum <= 2 || feelsLike <= 0
      ? "天冷风寒，已优先找暖和室内歇脚点"
      : tempNum >= 34 || feelsLike >= 35
      ? "高温天，已优先找有空调的歇脚点"
      : windLevel >= 5
      ? "风较大，已优先找背风好停靠点"
      : "天气适宜，按顺路好停优先推荐";
    w.source = "amap_live";
    w.fetched_at = new Date().toISOString();
    return res.status(200).json({ ok: true, weather: w, trace_logs: traces });
  }

  res.status(200).json({
    ok: false,
    error: "实时天气暂不可用",
    trace_logs: traces,
  });
}
