// Vercel Serverless Function: 对应本地 server.py 的 POST /api/sandbox/analyze（全国任意地点选址与餐馆实时评估）

function maskKey(k) {
  return k && k.length >= 8 ? `${k.slice(0, 4)}****${k.slice(-4)}` : "****";
}

function haversineM(lng1, lat1, lng2, lat2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lng2 - lng1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function classifyRoadParking(address, name) {
  const text = `${address || ""} ${name || ""}`;
  const arterial = ["大街", "三环", "四环", "二环", "五环", "高速", "立交", "主路", "大道", "高架"];
  const hutong = ["胡同", "窄巷", "弄堂"];
  const side = ["支路", "西路", "东街", "南街", "北街", "社区", "小区", "号院", "里", "巷", "园区"];
  if (arterial.some((k) => text.includes(k)) && !side.some((k) => text.includes(k))) return ["主干道严管段", 0.36, 0.22];
  if (hutong.some((k) => text.includes(k))) return ["老城胡同微巷", 0.78, 0.42];
  return ["小路/社区周边", 0.86, 0.80];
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

function detectRiderOffer(name) {
  const n = String(name || "");
  const rules = [
    [["永和大王"], "公开骑手餐：部分门店错峰享5折起（约15-22元，以门店为准）"],
    [["宏状元"], "公开骑手餐：部分门店错峰15元专属套餐（以门店为准）"],
    [["老乡鸡"], "公开骑手友好商家：部分门店错峰享专属折扣与歇脚"],
    [["肯德基", "KFC"], "公开骑手餐：部分门店凭骑士端券享专属折扣"],
    [["南城香", "和合谷", "嘉和一品"], "平价实惠 · 部分门店参与暖新餐/免费饮水"],
    [["沙县小吃", "庆丰包子"], "平价实惠 · 常见社区暖新合作餐馆"],
    [["便利蜂", "罗森", "7-ELEVEn", "711", "全家"], "24小时热食便当 · 便于错峰就餐与接热水"],
  ];
  for (const [kws, tag] of rules) {
    if (kws.some((k) => n.includes(k))) return tag;
  }
  return "";
}

async function amapGet(endpoint, params, apiKey, traces, note) {
  const safeParams = { ...params, key: maskKey(apiKey) };
  const qs = new URLSearchParams({ ...params, key: apiKey }).toString();
  const t0 = Date.now();
  let status = 0;
  let ok = false;
  let count = 0;
  let data = {};
  let err = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(`https://restapi.amap.com${endpoint}?${qs}`, { headers: { "User-Agent": "RiderHavenAI-Vercel/1.0" } });
      status = resp.status;
      data = await resp.json();
      ok = endpoint.startsWith("/v4/") ? data.errcode === 0 : data.status === "1";
      if (ok) count = (data.pois || data.lives || data.geocodes || data.data?.paths || (data.regeocode ? [data.regeocode] : [])).length;
      else err = String(data.info || data.errmsg || "");
      if (!ok && (err.includes("CUQPS") || err.includes("QPS")) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1))); // 遇高德 QPS 限流递增退避重试
        continue;
      }
      break;
    } catch (_) {}
  }
  traces.push({ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint, note, params: safeParams, http_status: status, ok, returned_items: count, latency_ms: Date.now() - t0, error: err });
  return { data, ok };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  const apiKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const cityInput = String(body.city || "北京").trim();
  const addrInput = String(body.address || "").trim();
  const radius = Math.max(800, Math.min(3500, Number(body.radius_m) || 1600));
  const traces = [];

  if (!addrInput) return res.status(400).json({ ok: false, error: "请输入地点名称" });

  let lng = null;
  let lat = null;
  let adcode = "";
  let locLabel = addrInput;
  let cityResolved = cityInput;

  const { data: ptData, ok: ptOk } = await amapGet("/v3/place/text", { keywords: addrInput, city: cityInput, offset: "3", page: "1", extensions: "all" }, apiKey, traces, `自定义评估地标检索:${cityInput}${addrInput}`); // extensions=all 以拿到真实 adcode
  if (ptOk && ptData.pois?.length) {
    const p = ptData.pois[0];
    const [px, py] = String(p.location || "").split(",").map(Number);
    if (Number.isFinite(px) && Number.isFinite(py)) {
      lng = px;
      lat = py;
      adcode = String(p.adcode || "");
      locLabel = p.name || addrInput;
      cityResolved = String(p.cityname || cityInput);
    }
  }
  if (lng == null || lat == null) return res.status(200).json({ ok: false, error: "未能识别该地点，请换个更具体的路名或商圈名", trace_logs: traces });

  if (!adcode) {
    // 兜底用逆地理编码补全区县 adcode，确保天气查询对应所选地点而非北京
    const { data: revData, ok: revOk } = await amapGet(
      "/v3/geocode/regeo",
      { location: `${lng.toFixed(6)},${lat.toFixed(6)}`, extensions: "base" },
      apiKey,
      traces,
      "逆地理编码补全评估区县编码"
    );
    if (revOk && revData.regeocode?.addressComponent?.adcode) {
      adcode = String(revData.regeocode.addressComponent.adcode);
    }
  }
  adcode = adcode || "110000";

  const queries = [
    ["swap", "换电柜|换电站|铁塔换电|小哈换电|电动车充电", null, 20],
    ["toilet", "公共厕所", "200300", 20],
    ["station", "工会驿站|暖新驿站|劳动者港湾|工行驿站|党群服务中心|社区服务站|24小时便利店|链家", null, 15],
    ["food", "快餐|面馆|拉面|包子|沙县|永和大王|老乡鸡|南城香|和合谷|便利蜂|罗森|饺子", "050300|050100|060200", 25],
    ["courier", "顺丰|菜鸟驿站|京东快递|中通快递|圆通快递", null, 15],
  ];
  const swapKeep = ["换电", "电动车", "电动自行车", "充电棚", "爱玛", "雅迪", "小牛", "九号"]; // 高德按关键词模糊匹配，搜“换电柜”会带出写字楼和充电宝，只留名称对得上的
  const badEv = ["汽车充电", "汽车换电", "巧克力换电", "北汽", "蓝谷", "奥动", "易易换电", "特斯拉", "蔚来", "小鹏", "理想超充", "极氪", "超级充电", "开迈斯", "特来电", "星星充电", "国家电网充电", "中石化", "中国石化"];
  const badSt = ["卫生服务", "卫生院", "卫生站", "医院", "诊所", "门诊", "药房", "康养", "停车场", "生鲜", "物业公司", "菜鸟", "快鸟", "快递", "派出所", "司法所", "警务站", "消防", "计生", "家政", "维修", "洗车", "ATM", "自助银行"];
  const poisByCat = {};

  // 并发执行 5 类 POI 采集与实时天气请求（大幅缩短云端函数响应时间）
  const [poiResults, weatherRes] = await Promise.all([
    Promise.all(
      queries.map(async ([cat, kw, types, limit]) => {
        const params = { location: `${lng.toFixed(6)},${lat.toFixed(6)}`, keywords: kw, radius: String(radius), offset: String(limit), page: "1", extensions: "all", sortrule: "distance" };
        if (types) params.types = types;
        const { data, ok } = await amapGet("/v3/place/around", params, apiKey, traces, `自定义区域采集:${locLabel}-${cat}`);
        const list = [];
        const localSeen = new Set();
        if (ok && Array.isArray(data.pois)) {
          for (const raw of data.pois) {
            const [px, py] = String(raw.location || "").split(",").map(Number);
            if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
            const pid = String(raw.id || `${cat}_${px}_${py}`);
            if (localSeen.has(pid)) continue;
            const nm = String(raw.name || "").trim();
            if (cat === "swap" && (!swapKeep.some((k) => nm.includes(k)) || badEv.some((b) => nm.includes(b)))) continue;
            if (cat === "station" && badSt.some((b) => nm.includes(b))) continue;
            const addr = Array.isArray(raw.address) ? "" : String(raw.address || "");
            const costRaw = raw.biz_ext && !Array.isArray(raw.biz_ext.cost) ? Number(raw.biz_ext.cost) : NaN;
            const avgCost = Number.isFinite(costRaw) && costRaw > 0 ? Math.round(costRaw) : null;
            if (cat === "food" && avgCost !== null && avgCost > 40) continue;
            const [roadTier, ebP, triP] = classifyRoadParking(addr, nm);
            const is24h = cat === "swap" || ["24小时", "便利蜂", "罗森", "7-ELEVEn", "全家", "永和大王", "麦当劳", "肯德基"].some((k) => nm.includes(k));
            const isGov = ["党群", "政务", "工会", "社区服务"].some((k) => nm.includes(k));
            list.push({
              id: pid,
              name: nm,
              category: cat,
              address: addr || "见地图定位",
              lng: Number(px.toFixed(6)),
              lat: Number(py.toFixed(6)),
              road_tier: roadTier,
              ebike_parking_score: ebP,
              tricycle_parking_score: triP,
              hours: is24h ? "00:00-24:00" : isGov ? "09:00-17:30 (工作日为主)" : "08:00-22:00",
              open_24h: is24h,
              open_night: is24h || (["toilet", "food"].includes(cat) && !isGov),
              open_offpeak: true,
              avg_cost: avgCost,
              rider_offer: cat === "food" ? detectRiderOffer(nm) : "",
            });
            localSeen.add(pid);
          }
        }
        return [cat, list];
      })
    ),
    amapGet("/v3/weather/weatherInfo", { city: adcode, extensions: "base" }, apiKey, traces, `天气查询:${adcode}`),
  ]);

  for (const [cat, list] of poiResults) poisByCat[cat] = list;

  for (let i = 0; i < poisByCat.station.length; i++) {
    const st = poisByCat.station[i];
    const sm = Math.round(haversineM(lng, lat, st.lng, st.lat));
    st.center_straight_m = sm;
    st.center_ride_m = Math.round(sm * 1.32);
    st.center_ride_min = Number((st.center_ride_m / 270).toFixed(1));
    st.detour_ratio = 1.32;
  }

  const { data: wData, ok: wOk } = weatherRes;
  const weatherIsLive = Boolean(wOk && wData.lives?.length);
  const weather = weatherIsLive ? { ...wData.lives[0] } : { city: cityResolved, adcode, weather: "晴", temperature: "8", winddirection: "北", windpower: "≤3", humidity: "45" };
  const tempNum = Number(weather.temperature ?? 15);
  const humNum = Number(weather.humidity ?? 45);
  const { feelsLike, windLevel } = computeFeelsLike(Number.isFinite(tempNum) ? tempNum : 15, weather.windpower, Number.isFinite(humNum) ? humNum : 45);
  const isRainSnow = ["雨", "雪", "雹", "沙", "暴"].some((k) => String(weather.weather || "").includes(k));
  const severeWeather = isRainSnow || tempNum <= 2 || feelsLike <= 0 || tempNum >= 34 || windLevel >= 5;
  weather.feels_like = feelsLike;
  weather.severe_alert = severeWeather;
  weather.weather_tip = isRainSnow ? "雨雪天，已优先找室内避雨歇脚点" : tempNum <= 2 || feelsLike <= 0 ? "天冷风寒，已优先找暖和室内歇脚点" : tempNum >= 34 || feelsLike >= 35 ? "高温天，已优先找有空调的歇脚点" : windLevel >= 5 ? "风较大，已优先找背风好停靠点" : "天气适宜，按顺路好停优先推荐";
  weather.source = weatherIsLive ? "amap_live" : "fallback";
  weather.fetched_at = new Date().toISOString();
  const areaKm2 = Number((Math.PI * (radius / 1000) ** 2).toFixed(1));

  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    ok: true,
    weather,
    trace_logs: traces,
    district: {
      id: `custom_${Date.now() % 100000}`,
      name: locLabel,
      district: cityResolved,
      adcode,
      archetype: `实时评估区（半径 ${(radius / 1000).toFixed(1)} km）`,
      is_custom: true,
      center: [Number(lng.toFixed(6)), Number(lat.toFixed(6))],
      search_radius_m: radius,
      v1_metrics: { area_km2: areaKm2, catering_total: `实采 ${poisByCat.food.length} 家`, job_housing_ratio: "实时半径估算", est_scale_num: Math.max(poisByCat.food.length * 12, 180) },
      night_economy_factor: 1.05,
      arterial_strictness: 0.72,
      enclosure_barrier_factor: 0.62,
      weather_snapshot: weather,
      pois: poisByCat,
    },
  });
}
