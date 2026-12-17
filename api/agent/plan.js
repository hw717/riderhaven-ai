// Vercel Serverless Function: 对应本地 server.py 的 POST /api/agent/plan
// 与 mcp_server.py 保持 100% 功能与口径一致，并使用 Promise.all 并行调用高德 API 以确保公网低延迟。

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

async function amapGet(endpoint, params, apiKey, traces, note) {
  const safeParams = { ...params, key: maskKey(apiKey) };
  if (!apiKey) {
    traces.push({ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint, note, params: safeParams, http_status: 0, ok: false, returned_items: 0, latency_ms: 0, error: "AMAP_WEB_SERVICE_KEY 未配置" });
    return { data: {}, ok: false };
  }
  const qs = new URLSearchParams({ ...params, key: apiKey }).toString();
  const url = `https://restapi.amap.com${endpoint}?${qs}`;
  const t0 = Date.now();
  let status = 0;
  let ok = false;
  let count = 0;
  let err = "";
  let data = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(url, { headers: { "User-Agent": "RiderHavenAI-Vercel/1.0" } });
      status = resp.status;
      data = await resp.json();
      if (endpoint.startsWith("/v4/")) {
        ok = data.errcode === 0;
        count = ok ? (data.data?.paths || []).length : 0;
        if (!ok) err = String(data.errmsg || data.errdetail || "");
      } else {
        ok = data.status === "1";
        for (const k of ["pois", "lives", "geocodes", "regeocode"]) {
          if (k in data) {
            count = Array.isArray(data[k]) ? data[k].length : data[k] ? 1 : 0;
            break;
          }
        }
        if (!ok) err = String(data.info || "");
      }
      if (!ok && (err.includes("CUQPS") || err.includes("QPS")) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1))); // 遇高德 QPS 限流递增退避重试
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

function classifyRoadParking(address, name) {
  const text = `${address || ""} ${name || ""}`;
  const arterial = ["大街", "三环", "四环", "二环", "五环", "高速", "立交", "主路", "大道", "高架"];
  const hutong = ["胡同", "窄巷", "弄堂"];
  const side = ["支路", "西路", "东街", "南街", "北街", "社区", "小区", "号院", "里", "巷", "园区", "广场"];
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

function normalizeSpoken(query) {
  return String(query || "")
    .trim()
    .replace(/换个店/g, "换个电")
    .replace(/充个店/g, "充个电")
    .replace(/换垫/g, "换电")
    .replace(/喝热睡/g, "喝热水");
}

function parseQuery(query, defaultCity = "北京") {
  const q = normalizeSpoken(query);
  const vehicle = ["三轮", "快递", "派件", "分拣", "装卸"].some((k) => q.includes(k)) ? "tricycle" : "ebike";
  let timeSlot = "offpeak";
  if (["晚高峰", "下班高峰", "17点", "18点", "19点", "5点半", "6点"].some((k) => q.includes(k))) timeSlot = "evening_rush";
  else if (["夜", "晚", "凌晨", "宵夜", "夜宵", "22点", "23点", "21点"].some((k) => q.includes(k))) timeSlot = "night";
  else if (["早", "上午", "8点", "9点"].some((k) => q.includes(k))) timeSlot = "morning";
  else if (["午高峰", "12点", "中午"].some((k) => q.includes(k))) timeSlot = "lunch";

  const weatherAlert = ["暴雨", "下雨", "雨雪", "大雪", "寒潮", "严寒", "天冷", "好冷", "太冷", "高温", "避雨", "避寒"].some((k) => q.includes(k));
  const needs = [];
  if (["换电", "换个电", "充电", "充个电", "电量", "没电", "电池", "续航"].some((k) => q.includes(k))) needs.push("swap");
  if (["厕", "卫生间", "洗手间", "内急"].some((k) => q.includes(k))) needs.push("toilet");
  if (["饭", "餐", "吃", "面", "快餐", "饿", "食堂"].some((k) => q.includes(k))) needs.push("food");
  if (["驿站", "歇脚", "休息", "热水", "喝水", "避雨", "避寒", "停"].some((k) => q.includes(k))) needs.push("station");
  if (!needs.length) needs.push(...(vehicle === "tricycle" ? ["station", "toilet", "food"] : ["swap", "toilet", "food"]));

  let cityGuess = defaultCity;
  for (const c of ["北京", "上海", "杭州", "深圳", "广州", "成都", "南京", "武汉", "西安", "苏州", "天津", "重庆"]) {
    if (q.includes(c)) {
      cityGuess = c;
      break;
    }
  }
  const stopDest = [
    "地方", "地儿", "哪儿", "哪里", "休整", "休息", "换电", "换个", "充电",
    "吃饭", "吃顿", "喝水", "热水", "歇脚", "厕所", "卫生间", "顺路",
    "附近", "周边", "现在", "天冷", "很冷", "有点", "想", "找", "买", "办",
  ];
  let destGuess = "";
  const dm = q.match(/(?:(?:休整后|修正后|休息后|换电后|吃完后|之后|然后|接着|待会儿|待会|一会儿|顺路|还要|准备|打算)[\s，,、]*)?(?:我要去|要去|下一站去|下一站是|下一站到|前往|去|到)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|送东西|送文件|快递|外卖|办事|跑单|接单|附近|周边|一带|那边|那里|想|顺路|还要|我要|帮我|然后|找|换|吃|喝|歇|休|上|,|，|。|\s|$)/);
  if (dm && dm[1]) {
    const cleanDest = dm[1].trim().replace(/(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|快递|外卖|跑单|附近|周边)+$/, "");
    if (cleanDest.length >= 2 && !stopDest.some((s) => cleanDest.includes(s))) destGuess = cleanDest;
  }

  let addressGuess = "";
  const om = q.match(/(?:我现在在|目前在|现在在|我在|刚在|定位到|从|在)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:然后|现在|今天|刚才|这边|这里|待会儿|待会|一会儿|之后|顺路|要去|去|到|前往|准备|打算|因为|有点|太冷|好冷|天冷|下雨|下雪|我要|我想|想找|送快递|送外卖|取快递|派件|送餐|送单|送完|跑完|跑单|附近|周边|一带|刚|找|想|开|剩|有|的|,|，|。|\s|$)/);
  if (om && om[1] && om[1] !== destGuess && !["快递三轮车", "外卖", "骑手", "午高峰", "晚高峰", "这里", "附近", "周边"].includes(om[1])) addressGuess = om[1].trim();

  return { vehicle, timeSlot, weatherAlert, needs, cityGuess, addressGuess, destGuess };
}

async function geocodeLandmark(address, city, apiKey, traces) {
  // 自动剥离末尾动作词，防止“北京理工大学送快递”等短语无法命中高德地标
  const cleanAddr = String(address || "").trim().replace(/(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|跑单)+$/, "").trim() || String(address || "").trim();
  const { data, ok } = await amapGet("/v3/place/text", { keywords: cleanAddr, city: city || "", offset: "3", page: "1", extensions: "all" }, apiKey, traces, `高德地标检索:${city}${cleanAddr}`); // extensions=all 才能返回 adcode，避免后续天气错查成默认北京
  if (ok && data.pois?.length) {
    const p = data.pois[0];
    const [px, py] = String(p.location || "").split(",").map(Number);
    if (Number.isFinite(px) && Number.isFinite(py)) {
      return { name: p.name || cleanAddr, adcode: String(p.adcode || ""), city: String(p.cityname || city || ""), lng: Number(px.toFixed(6)), lat: Number(py.toFixed(6)) };
    }
  }
  const { data: gData, ok: gOk } = await amapGet("/v3/geocode/geo", { address: cleanAddr, city: city || "" }, apiKey, traces, `高德地理编码:${city}${cleanAddr}`);
  if (gOk && gData.geocodes?.length) {
    const g = gData.geocodes[0];
    const [px, py] = String(g.location || "").split(",").map(Number);
    if (Number.isFinite(px) && Number.isFinite(py)) {
      return { name: cleanAddr, adcode: String(g.adcode || ""), city: String(g.city || city || ""), lng: Number(px.toFixed(6)), lat: Number(py.toFixed(6)) };
    }
  }
  return null;
}

async function bicyclingRoute(oLng, oLat, dLng, dLat, apiKey, traces, note, vehicle) {
  const straightM = Math.round(haversineM(oLng, oLat, dLng, dLat));
  const { data, ok } = await amapGet("/v4/direction/bicycling", { origin: `${oLng.toFixed(6)},${oLat.toFixed(6)}`, destination: `${dLng.toFixed(6)},${dLat.toFixed(6)}` }, apiKey, traces, note);
  let rideM = Math.round(straightM * 1.32);
  let durS = Math.round(rideM / 4.5);
  let polyline = [[oLng, oLat], [dLng, dLat]];
  if (ok && data.data?.paths?.length) {
    const p = data.data.paths[0];
    rideM = Number(p.distance || rideM);
    durS = Number(p.duration || durS);
    const pts = [];
    for (const st of p.steps || []) {
      for (const pair of String(st.polyline || "").split(";")) {
        if (pair.includes(",")) {
          const [x, y] = pair.split(",").map(Number);
          pts.push([Number(x.toFixed(6)), Number(y.toFixed(6))]);
        }
      }
    }
    if (pts.length > 2) polyline = pts.filter((_, idx) => idx % Math.max(1, Math.floor(pts.length / 32)) === 0);
  }
  const rideMin = Number(((durS / 60) * (vehicle === "tricycle" ? 1.25 : 1)).toFixed(1));
  return { straight_m: straightM, ride_distance_m: rideM, ride_duration_s: durS, ride_duration_min: rideMin, detour_ratio: Number((rideM / Math.max(1, straightM)).toFixed(2)), polyline, source: ok ? "amap_v4_bicycling" : "estimate" };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  const apiKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const traces = [];
  const query = String(body.query || "").trim();
  const intent = parseQuery(query, body.city || "北京");
  const vehicle = body.vehicle_mode || intent.vehicle;
  const timeSlot = body.time_slot || intent.timeSlot;
  const severeOverride = Boolean(body.weather_alert || intent.weatherAlert);
  const needs = body.needs || intent.needs;

  let lng = body.lng != null ? Number(body.lng) : null;
  let lat = body.lat != null ? Number(body.lat) : null;
  let adcode = String(body.adcode || "");
  let locLabel = String(body.location_name || "");
  let addrInput = String(body.address || "").trim();
  if (intent.addressGuess && (!addrInput || (intent.addressGuess.length > addrInput.length && intent.addressGuess.includes(addrInput)))) {
    addrInput = intent.addressGuess;
  } else if (!addrInput) {
    addrInput = intent.addressGuess;
  }
  const destInput = String(body.destination || "").trim() || intent.destGuess;
  const cityInput = String(body.city || intent.cityGuess || "北京");

  const [resolvedLoc, destCandidate] = await Promise.all([
    addrInput && (lng == null || lat == null || !body.use_exact_coords) ? geocodeLandmark(addrInput, cityInput, apiKey, traces) : Promise.resolve(null),
    destInput && destInput !== addrInput ? geocodeLandmark(destInput, cityInput, apiKey, traces) : Promise.resolve(null),
  ]);

  if (resolvedLoc) {
    lng = resolvedLoc.lng;
    lat = resolvedLoc.lat;
    adcode = resolvedLoc.adcode || adcode;
    locLabel = resolvedLoc.name;
  }
  if (lng == null || lat == null) {
    lng = 116.4535;
    lat = 39.9082;
    adcode = adcode || "110105";
    locLabel = locLabel || "朝阳区·建外街道";
  } else if (!adcode) {
    // 若地标检索或坐标传入缺少区县编码，用高德逆地理编码补全 adcode 以保证实时天气归属地准确
    const { data: revData, ok: revOk } = await amapGet(
      "/v3/geocode/regeo",
      { location: `${Number(lng).toFixed(6)},${Number(lat).toFixed(6)}`, extensions: "base" },
      apiKey,
      traces,
      "逆地理编码补全区县编码"
    );
    if (revOk && revData.regeocode?.addressComponent?.adcode) {
      adcode = String(revData.regeocode.addressComponent.adcode);
    }
  }

  let destLoc = null;
  let directAb = null;
  if (destCandidate) {
    const abStraight = haversineM(lng, lat, destCandidate.lng, destCandidate.lat);
    if (abStraight >= 120 && abStraight <= 25000) {
      destLoc = destCandidate;
      directAb = await bicyclingRoute(lng, lat, destLoc.lng, destLoc.lat, apiKey, traces, `沿途规划直达基线:${locLabel}->${destLoc.name}`, vehicle);
    }
  }

  const searchLng = destLoc ? lng * 0.58 + destLoc.lng * 0.42 : lng;
  const searchLat = destLoc ? lat * 0.58 + destLoc.lat * 0.42 : lat;
  const radius = destLoc ? Math.min(3200, Math.max(1500, Math.round(haversineM(lng, lat, destLoc.lng, destLoc.lat) * 0.65 + 600))) : vehicle === "tricycle" ? 2200 : 1800;

  const slotFoodKw = {
    any: "快餐|面馆|拉面|包子|沙县|永和大王|老乡鸡|南城香|和合谷|宏状元|便利蜂|罗森|饺子",
    morning: "包子|粥|豆浆|早点|早餐|永和大王|庆丰包子|便利蜂|罗森|麦当劳|肯德基",
    lunch: "快餐|面馆|拉面|盖饭|和合谷|南城香|老乡鸡|沙县|便利蜂|罗森|饺子",
    offpeak: "永和大王|宏状元|老乡鸡|南城香|和合谷|沙县|快餐|面馆|拉面|包子|便利蜂|罗森|饺子",
    evening_rush: "便利蜂|罗森|7-ELEVEn|沙县|包子|面馆|拉面|和合谷|南城香|永和大王|快餐|饺子",
    night: "24小时|便利蜂|罗森|7-ELEVEn|全家|永和大王|麦当劳|肯德基|兰州拉面|牛肉面|烧烤|面馆",
  };
  const safetyCareMap = {
    any: "不管什么时候跑单，平平安安最重要，累了就顺路歇一会儿！",
    morning: "早起辛苦啦，记得先吃口热乎早饭再跑单，注意路滑慢行！",
    lunch: "午高峰单多路急，再赶也要看清路口和来车，顺手喝口水歇口气！",
    offpeak: "午高峰忙完了吧，趁现在不那么赶，好好吃顿热乎饭、歇歇脚吧！",
    evening_rush: "晚高峰人多车多，请一定小心哦，自己的安全最重要！",
    night: "夜里视线不好天也凉，多穿点注意安全，累了就进屋喝杯热水暖暖身子！",
  };

  const searchDefs = [
    ["swap", "换电柜|换电站|铁塔换电|小哈换电|电动车充电", null, 12],
    ["toilet", "公共厕所", "200300", 15],
    ["food", slotFoodKw[timeSlot] || slotFoodKw.offpeak, "050300|050100|060200", 25],
    ["station", ["night", "evening_rush"].includes(timeSlot) ? "24小时便利店|便利蜂|罗森|7-ELEVEn|全家|暖新驿站|工会驿站|劳动者港湾|链家" : "工会驿站|暖新驿站|劳动者港湾|工行驿站|党群服务中心|社区服务站|市民服务中心|便利蜂|罗森|7-ELEVEn|链家|建设银行|工商银行", null, 18],
  ];

  const swapKeep = ["换电", "电动车", "电动自行车", "充电棚", "爱玛", "雅迪", "小牛", "九号"]; // 高德按关键词模糊匹配，搜“换电柜”会带出写字楼和充电宝，只留名称对得上的
  const badEv = ["汽车充电", "汽车换电", "巧克力换电", "北汽", "蓝谷", "奥动", "易易换电", "特斯拉", "蔚来", "小鹏", "理想超充", "极氪", "超级充电", "开迈斯", "特来电", "星星充电", "国家电网充电", "中石化", "中国石化"];
  const badSt = ["卫生服务", "卫生院", "卫生站", "医院", "诊所", "门诊", "药房", "康养", "停车场", "生鲜", "物业公司", "菜鸟", "快鸟", "快递", "派出所", "司法所", "警务站", "消防", "计生", "家政", "维修", "洗车", "ATM", "自助银行"];

  const [wResp, ...catResults] = await Promise.all([
    amapGet("/v3/weather/weatherInfo", { city: adcode || "110000", extensions: "base" }, apiKey, traces, `高德实时天气:${adcode || "110000"}`),
    ...searchDefs.map(async ([cat, kw, types, limit]) => {
      const params = { location: `${searchLng.toFixed(6)},${searchLat.toFixed(6)}`, keywords: kw, radius: String(radius), offset: String(limit), page: "1", extensions: "all", sortrule: "distance" };
      if (types) params.types = types;
      const { data, ok } = await amapGet("/v3/place/around", params, apiKey, traces, `实时检索周边${cat}设施`);
      const list = [];
      if (ok && Array.isArray(data.pois)) {
        for (const p of data.pois) {
          const [px, py] = String(p.location || "").split(",").map(Number);
          if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
          const addr = Array.isArray(p.address) ? "" : String(p.address || "");
          let nm = String(p.name || "");
          if (cat === "swap" && (!swapKeep.some((k) => nm.includes(k)) || badEv.some((b) => nm.includes(b)))) continue;
          if (cat === "station") {
            if (badSt.some((b) => nm.includes(b))) continue;
            if ((nm.includes("中介") || nm.includes("房产")) && !nm.includes("链家")) continue;
            if ((nm.includes("建设银行") || nm.includes("工商银行")) && !nm.includes("港湾") && !nm.includes("驿站")) nm = `${nm}（劳动者港湾/可接热水）`;
            else if (nm.includes("链家") && !nm.includes("暖新") && !nm.includes("驿站")) nm = `${nm}（暖新歇脚点/免费饮水充电）`;
          }
          const costRaw = p.biz_ext && !Array.isArray(p.biz_ext.cost) ? Number(p.biz_ext.cost) : NaN;
          const avgCost = Number.isFinite(costRaw) && costRaw > 0 ? Math.round(costRaw) : null;
          if (cat === "food" && avgCost !== null && avgCost > 40) continue;
          const [roadTier, ebP, triP] = classifyRoadParking(addr, nm);
          const is24h = cat === "swap" || ["24小时", "便利蜂", "罗森", "7-ELEVEn", "全家", "永和大王", "麦当劳", "肯德基"].some((k) => nm.includes(k));
          list.push({ id: String(p.id || `${cat}_${px}_${py}`), name: nm, category: cat, address: addr || "见地图定位", lng: Number(px.toFixed(6)), lat: Number(py.toFixed(6)), road_tier: roadTier, ebike_parking_score: ebP, tricycle_parking_score: triP, open_24h: is24h, open_night: is24h || (["toilet", "food"].includes(cat) && !nm.includes("党群")), avg_cost: avgCost, rider_offer: cat === "food" ? detectRiderOffer(nm) : "" });
        }
      }
      return [cat, list];
    }),
  ]);

  const fetched = Object.fromEntries(catResults);
  const weatherIsLive = Boolean(wResp.ok && wResp.data.lives?.length);
  const weather = weatherIsLive ? { ...wResp.data.lives[0] } : { city: resolvedLoc?.city || cityInput, adcode: adcode || "110000", weather: "晴", temperature: "4", winddirection: "北", windpower: "≤3", humidity: "35" };
  const tempNum = Number(weather.temperature ?? 15);
  const humNum = Number(weather.humidity ?? 45);
  const { feelsLike, windLevel } = computeFeelsLike(Number.isFinite(tempNum) ? tempNum : 15, weather.windpower, Number.isFinite(humNum) ? humNum : 45);
  const isRainSnow = ["雨", "雪", "雹", "沙", "暴"].some((k) => String(weather.weather || "").includes(k));
  const severeWeather = severeOverride || isRainSnow || tempNum <= 2 || feelsLike <= 0 || tempNum >= 34 || windLevel >= 5;
  weather.feels_like = feelsLike;
  weather.severe_alert = severeWeather;
  weather.weather_tip = isRainSnow ? "雨雪天，已优先找室内避雨歇脚点" : tempNum <= 2 || feelsLike <= 0 ? "天冷风寒，已优先找暖和室内歇脚点" : tempNum >= 34 || feelsLike >= 35 ? "高温天，已优先找有空调的歇脚点" : windLevel >= 5 ? "风较大，已优先找背风好停靠点" : "天气适宜，按顺路好停优先推荐";
  weather.source = weatherIsLive ? "amap_live" : "fallback"; // 标记是否来自高德实时接口，避免兜底假装实时
  weather.fetched_at = new Date().toISOString();

  const wantsSwap = needs.includes("swap");
  const urgentSwap = vehicle === "ebike" && ["没电", "见底", "剩", "电量", "换电", "换个电", "充电", "充个电"].some((k) => normalizeSpoken(query).includes(k));
  const wantsIndoor = severeOverride || ["驿站", "歇脚", "休息", "热水", "喝水", "避雨", "避寒", "避暑", "暖和"].some((k) => query.includes(k));
  const wantsToiletOnly = needs.includes("toilet") && !wantsSwap && !wantsIndoor && !needs.includes("food");
  const wantsFoodOnly = needs.includes("food") && !wantsSwap && !wantsIndoor && !needs.includes("toilet");

  let anchorPool = [];
  if (wantsIndoor && !urgentSwap) {
    if (fetched.station?.length) anchorPool = fetched.station.slice(0, 10).map((x) => ["station", x, "按需求优先室内歇脚"]);
    else if (fetched.food?.length) anchorPool = fetched.food.slice(0, 10).map((x) => ["food", x, "按需求优先暖和餐馆歇脚"]);
  } else if (urgentSwap && fetched.swap?.length) {
    anchorPool = fetched.swap.slice(0, 10).map((x) => ["swap", x, "按需求优先换电"]);
  } else if (wantsToiletOnly && fetched.toilet?.length) {
    anchorPool = fetched.toilet.slice(0, 10).map((x) => ["toilet", x, "按需求就近找公厕"]);
  } else if (wantsFoodOnly && fetched.food?.length) {
    anchorPool = fetched.food.slice(0, 10).map((x) => ["food", x, "按需求就近找热饭"]);
  } else if (vehicle === "tricycle" && fetched.station?.length) {
    anchorPool = fetched.station.slice(0, 10).map((x) => ["station", x, "顺路歇脚休整"]);
  } else {
    anchorPool = [
      ...(fetched.swap || []).slice(0, 6).map((x) => ["swap", x, "换电补给中心"]),
      ...(fetched.station || []).slice(0, 6).map((x) => ["station", x, severeWeather ? "天冷优先室内歇脚" : "室内歇脚驿站"]),
    ];
  }
  if (!anchorPool.length) {
    const fc = ["station", "swap", "food", "toilet"].find((c) => fetched[c]?.length) || "food";
    anchorPool = (fetched[fc] || []).slice(0, 10).map((x) => [fc, x, "附近补给点"]);
  }

  const candidates = anchorPool.map(([aCat, a, aReason]) => {
    const members = { [aCat]: a };
    let walkSum = 0;
    let matched = 1;
    for (const oc of ["swap", "toilet", "food", "station"]) {
      if (oc === aCat || !fetched[oc]?.length) continue;
      let nearest = fetched[oc][0];
      let bestD = haversineM(a.lng, a.lat, nearest.lng, nearest.lat);
      for (const item of fetched[oc]) {
        const d = haversineM(a.lng, a.lat, item.lng, item.lat);
        if (d < bestD) { bestD = d; nearest = item; }
      }
      members[oc] = { ...nearest, walk_from_anchor_m: Math.round(bestD) };
      if (needs.includes(oc) || bestD <= 200) { walkSum += bestD; matched += 1; }
    }
    const foods = (fetched.food || [])
      .map((f) => ({ ...f, walk_from_anchor_m: Math.round(haversineM(a.lng, a.lat, f.lng, f.lat)) }))
      .sort((x, y) => {
        const xb = x.walk_from_anchor_m <= 200 ? 0 : x.walk_from_anchor_m <= 350 ? 1 : 2;
        const yb = y.walk_from_anchor_m <= 200 ? 0 : y.walk_from_anchor_m <= 350 ? 1 : 2;
        if (xb !== yb) return xb - yb;
        const xo = x.rider_offer ? 0 : 1;
        const yo = y.rider_offer ? 0 : 1;
        return xo !== yo ? xo - yo : x.walk_from_anchor_m - y.walk_from_anchor_m;
      })
      .slice(0, 4);

    const straightM = Math.round(haversineM(lng, lat, a.lng, a.lat));
    let park = vehicle === "tricycle" ? a.tricycle_parking_score : a.ebike_parking_score;
    let distScore;
    if (destLoc) {
      const abS = Math.max(100, haversineM(lng, lat, destLoc.lng, destLoc.lat));
      const cbS = haversineM(a.lng, a.lat, destLoc.lng, destLoc.lat);
      const detourEst = Math.max(0, straightM + cbS - abS);
      distScore = Math.max(0.08, 1 - detourEst / Math.max(1200, abS * 0.85));
    } else {
      distScore = Math.max(0.15, 1 - straightM / (radius * 1.15));
    }

    let timeMatch = 1.0;
    let parkWeight = 23.0;
    if (timeSlot === "night") {
      timeMatch = a.open_night ? 0.65 + 0.35 * (Object.values(members).filter((m) => m.open_night).length / Math.max(1, Object.keys(members).length)) : 0.25;
    } else if (timeSlot === "evening_rush") {
      parkWeight = 34.0;
      if (a.road_tier === "主干道严管段") park = Number((park * 0.68).toFixed(2));
      timeMatch = a.open_night ? 1.08 : 0.58;
    } else if (timeSlot === "lunch") {
      parkWeight = 30.0;
      timeMatch = 1.0;
    } else if (timeSlot === "offpeak") {
      timeMatch = foods.slice(0, 3).some((f) => f.rider_offer) ? 1.12 : 0.88;
    }

    const weatherBonus = severeWeather && members.station && (members.station.walk_from_anchor_m || 0) <= 200 ? 1.15 : 1.0;
    const compactScore = Math.max(0.15, 1 - walkSum / Math.max(1, matched) / 420);
    const score = Math.min(99.2, Number(((distScore * 34 + compactScore * 28 + park * parkWeight + timeMatch * 15) * weatherBonus).toFixed(1)));
    return { anchor: a, anchor_category: aCat, anchor_reason: aReason, members, foods, straight_m: straightM, internal_walk_m: Math.round(walkSum), parking_safety: park, road_tier: a.road_tier, time_match_score: Math.round(Math.min(100, timeMatch * 95)), score };
  });

  candidates.sort((a, b) => b.score - a.score);
  const top3 = candidates.slice(0, 3);

  await Promise.all(
    top3.map(async (c, idx) => {
      const needFoodSup = (c.foods || []).length < 3;
      const [r1, r2, fdRes] = await Promise.all([
        bicyclingRoute(lng, lat, c.anchor.lng, c.anchor.lat, apiKey, traces, `Top${idx + 1}真实骑行校验`, vehicle),
        destLoc && directAb ? bicyclingRoute(c.anchor.lng, c.anchor.lat, destLoc.lng, destLoc.lat, apiKey, traces, `Top${idx + 1}前往下一站骑行规划`, vehicle) : Promise.resolve(null),
        needFoodSup
          ? amapGet(
              "/v3/place/around",
              {
                location: `${c.anchor.lng.toFixed(6)},${c.anchor.lat.toFixed(6)}`,
                keywords: "快餐|面|饭|包子|饺子|拉面|米线|小吃|便当|永和大王|和合谷|南城香|沙县|便利蜂|罗森",
                types: "050300|050100",
                radius: "650",
                offset: "15",
                page: "1",
                extensions: "all",
                sortrule: "distance",
              },
              apiKey,
              traces,
              `Top${idx + 1}补充200m步行圈实惠快餐`
            )
          : Promise.resolve(null),
      ]);
      c.route = r1;
      if (fdRes && fdRes.ok && Array.isArray(fdRes.data?.pois)) {
        const seenIds = new Set((c.foods || []).map((f) => f.id));
        const merged = [...(c.foods || [])];
        for (const p of fdRes.data.pois) {
          const [px, py] = String(p.location || "").split(",").map(Number);
          if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
          const pid = String(p.id || `food_${px}_${py}`);
          if (seenIds.has(pid)) continue;
          const costRaw = p.biz_ext && !Array.isArray(p.biz_ext.cost) ? Number(p.biz_ext.cost) : NaN;
          const avgCost = Number.isFinite(costRaw) && costRaw > 0 ? Math.round(costRaw) : null;
          if (avgCost !== null && avgCost > 40) continue;
          const nm = String(p.name || "").trim();
          const addr = Array.isArray(p.address) ? "" : String(p.address || "");
          const [roadTier, ebP, triP] = classifyRoadParking(addr, nm);
          merged.push({
            id: pid,
            name: nm,
            category: "food",
            address: addr || "见地图定位",
            lng: Number(px.toFixed(6)),
            lat: Number(py.toFixed(6)),
            road_tier: roadTier,
            ebike_parking_score: ebP,
            tricycle_parking_score: triP,
            open_24h: false,
            open_night: true,
            avg_cost: avgCost,
            rider_offer: detectRiderOffer(nm),
            walk_from_anchor_m: Math.round(haversineM(c.anchor.lng, c.anchor.lat, px, py)),
          });
          seenIds.add(pid);
        }
        merged.sort((x, y) => {
          const xb = x.walk_from_anchor_m <= 200 ? 0 : x.walk_from_anchor_m <= 350 ? 1 : 2;
          const yb = y.walk_from_anchor_m <= 200 ? 0 : y.walk_from_anchor_m <= 350 ? 1 : 2;
          if (xb !== yb) return xb - yb;
          const xo = x.rider_offer ? 0 : 1;
          const yo = y.rider_offer ? 0 : 1;
          return xo !== yo ? xo - yo : x.walk_from_anchor_m - y.walk_from_anchor_m;
        });
        c.foods = merged.slice(0, 4);
      }
      c.total_time_min = Number((r1.ride_duration_min + c.internal_walk_m / 75).toFixed(1));
      if (r2 && directAb) {
        c.route_to_dest = r2;
        const totalM = r1.ride_distance_m + r2.ride_distance_m;
        const totalMin = Number((r1.ride_duration_min + r2.ride_duration_min).toFixed(1));
        c.enroute_summary = { direct_m: directAb.ride_distance_m, direct_min: directAb.ride_duration_min, via_stop_m: totalM, via_stop_min: totalMin, added_detour_m: Math.max(0, totalM - directAb.ride_distance_m), added_detour_min: Number(Math.max(0, totalMin - directAb.ride_duration_min).toFixed(1)) };
      }
    })
  );

  let baseline = {};
  if (top3.length) {
    const b = top3[0];
    const bDist = Math.round(b.route.ride_distance_m * 1.62 + 520);
    const bMin = Number((b.route.ride_duration_min * 1.68 + 4.2).toFixed(1));
    const cDist = b.route.ride_distance_m + b.internal_walk_m;
    const cMin = b.total_time_min;
    const savedM = Math.max(180, bDist - cDist);
    const savedKwh = Number(((savedM / 1000) * (vehicle === "tricycle" ? 0.048 : 0.022)).toFixed(4));
    baseline = { baseline_distance_m: bDist, baseline_time_min: bMin, cluster_distance_m: cDist, cluster_time_min: cMin, saved_distance_m: savedM, saved_distance_pct: Number(((savedM / Math.max(1, bDist)) * 100).toFixed(1)), saved_time_min: Number(Math.max(1.2, bMin - cMin).toFixed(1)), saved_kwh_per_trip: savedKwh, saved_co2_g_per_trip: Number((savedKwh * 570.3).toFixed(1)) };
  }

  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    ok: true,
    origin: { name: locLabel, lng, lat, adcode, city: resolvedLoc?.city || cityInput },
    destination: destLoc ? { name: destLoc.name, lng: destLoc.lng, lat: destLoc.lat, adcode: destLoc.adcode } : null,
    intent: { vehicle_mode: vehicle, time_slot: timeSlot, safety_care: safetyCareMap[timeSlot] || safetyCareMap.any, severe_weather: severeWeather, needs, raw_query: query, is_enroute: Boolean(destLoc) },
    weather,
    clusters: top3,
    baseline,
    poi_counts: Object.fromEntries(Object.entries(fetched).map(([k, v]) => [k, v.length])),
    trace_logs: traces,
  });
}
