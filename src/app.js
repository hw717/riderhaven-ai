// 暖途智驿 (RiderHaven AI) 主应用控制器
import { loadAmapJsApi, RiderMapEngine } from "./mapEngine.js";
import {
  computeFeelsLikeClient,
  diagnoseStations,
  matchFriendlyCanteens,
  solveLocalFallbackClusters,
  solveMclpPlacement,
} from "./spatialAlgo.js";
import { escapeHtml, TraceLogger } from "./traceLogger.js";

const state = {
  activeView: "rider",
  config: null,
  cityConfig: null,
  dataset: null,
  traceLogger: new TraceLogger(),

  riderVehicle: "ebike",
  riderTimeSlot: "auto",
  riderWeatherAlert: false,
  riderExactCoords: null,
  riderPlanResult: null,
  riderSelectedIdx: 0,
  riderMap: null,

  currentWeather: null,
  weatherTarget: { adcode: "110105", city: "北京", address: "国贸建外SOHO" }, // 当前天气跟踪的活跃地点，供定位切换与定时刷新复用
  weatherLastFetchedAt: 0,
  weatherReqSeq: 0,
  weatherDebounceTimer: null,

  sandboxDistrictId: "jianwai",
  customDistricts: {},
  sandboxTimeSlot: "offpeak",
  sandboxVehicle: "ebike",
  sandboxFacilityType: "station_24h",
  sandboxNewCount: 4,
  sandboxRideLimitMin: 5,
  sandboxArterialWeight: 70,
  sandboxLayers: {
    heatmap: true,
    stations: true,
    mclp: true,
    baselineRing: true,
    swap: true,
    toilet: false,
    courier: false,
  },
  sandboxMap: null,
  sandboxChart: null,

  canteenDistrictFilter: "all",
  overviewCharts: [],
};

const SLOT_HINTS = {
  any: "不管什么时候跑单，平平安安最重要，累了就顺路歇一会儿！",
  morning: "早起辛苦啦，记得先吃口热乎早饭再跑单，注意路滑慢行！",
  lunch: "午高峰单多路急，再赶也要看清路口和来车，顺手喝口水歇口气！",
  offpeak: "午高峰忙完了吧，趁现在不那么赶，好好吃顿热乎饭、歇歇脚吧！",
  evening_rush: "晚高峰人多车多，请一定小心哦，自己的安全最重要！",
  night: "夜里视线不好天也凉，多穿点注意安全，累了就进屋喝杯热水暖暖身子！",
};

const SLOT_LABELS = {
  morning: "早间",
  lunch: "午高峰",
  offpeak: "午后错峰",
  evening_rush: "晚高峰",
  night: "晚间夜宵",
};

function detectCurrentTimeSlot() {
  const now = new Date();
  const h = now.getHours();
  const m = now.getMinutes();
  if (h >= 6 && h < 11) return "morning";
  if (h >= 11 && h < 14) return "lunch";
  if (h >= 14 && h < 17) return "offpeak";
  if (h === 17 || h === 18 || (h === 19 && m <= 30)) return "evening_rush";
  return "night";
}

function getEffectiveTimeSlot(slotVal) {
  return slotVal === "auto" ? detectCurrentTimeSlot() : slotVal;
}

function updateSlotHintText(slotVal) {
  const el = $("slot-hint-line");
  if (!el) return;
  const eff = getEffectiveTimeSlot(slotVal);
  if (slotVal === "auto") {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    el.textContent = `当前 ${hh}:${mm}（${SLOT_LABELS[eff]}）· ${SLOT_HINTS[eff]}`;
  } else {
    el.textContent = SLOT_HINTS[slotVal] || "";
  }
  el.style.color = "#96562a";
  el.style.fontWeight = eff === "evening_rush" || eff === "night" ? "600" : "500";
}

const QUICK_SCENARIOS = [
  {
    label: "朗琴园 → 太平里 · 顺路休整",
    vehicle: "tricycle",
    timeSlot: "morning",
    weather: false,
    city: "北京",
    address: "广安门外朗琴园",
    destination: "太平里",
    query: "在广安门外朗琴园派件，想找小路好停靠不堵路、附近有公厕和实惠快餐的休整点。休整后，我要去太平里派件。",
  },
  {
    label: "建外SOHO · 午后换电吃饭",
    vehicle: "ebike",
    timeSlot: "offpeak",
    weather: false,
    city: "北京",
    address: "国贸建外SOHO",
    destination: "",
    query: "刚在国贸附近跑完午高峰，剩15%电，找个顺路能换电、有公厕、能吃实惠热饭且好停的地方",
  },
  {
    label: "北新桥 · 晚上歇脚喝热水",
    vehicle: "ebike",
    timeSlot: "night",
    weather: true,
    city: "北京",
    address: "北新桥簋街",
    destination: "",
    query: "晚上在北新桥跑夜宵单，天挺冷的，想找还开着门能歇脚喝热水、有公厕和热饭的地方",
  },
  {
    label: "中关村 · 顺路换电加简餐",
    vehicle: "ebike",
    timeSlot: "offpeak",
    weather: false,
    city: "北京",
    address: "中关村大街",
    destination: "",
    query: "在中关村附近送完单，想找顺路换电、上公厕、吃顿便宜热饭的地方",
  },
  {
    label: "北七家 · 附近换电与面馆",
    vehicle: "ebike",
    timeSlot: "offpeak",
    weather: false,
    city: "北京",
    address: "昌平北七家",
    destination: "",
    query: "在北七家这边跑远单电量见底，想找附近能换电和吃碗热面的地方",
  },
  {
    label: "杭州 · 未来科技城",
    vehicle: "ebike",
    timeSlot: "offpeak",
    weather: false,
    city: "杭州",
    address: "杭州未来科技城",
    destination: "",
    query: "在杭州未来科技城跑完午高峰，找附近能换电、上公厕和吃顿实惠快餐的地方",
  },
];

function $(id) {
  return document.getElementById(id);
}

function getDistrictById(id) {
  if (state.customDistricts[id]) return state.customDistricts[id];
  return (state.dataset?.districts || []).find((d) => d.id === id) || state.dataset?.districts?.[0];
}

function formatParkingHint(score, roadTier, vehicleMode) {
  if (roadTier === "老城胡同微巷" && vehicleMode === "tricycle") return "窄巷注意会车·勿占通道";
  if (score >= 0.78) return "非主干道·请停白线区";
  if (score >= 0.55) return "路侧短停·留意白线";
  return "主路易严管·请找侧街白线";
}

async function bootstrap() {
  try {
    const [cfgResp, cityResp, dataResp, logResp] = await Promise.all([
      fetch("/api/config").then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
      fetch("./config/city_config.json").then((r) => r.json()),
      fetch("./data/beijing_5streets_dataset.json").then((r) => r.json()),
      fetch("./logs/amap_call_trace_sample.json").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);

    state.config = cfgResp;
    state.cityConfig = cityResp;
    state.dataset = dataResp;

    if (logResp?.logs) {
      state.traceLogger.seedInitial(logResp.logs);
    }

    // 默认“按当前时间自动匹配”，无需手动挑选时段；也可随时切为“不限时段”或指定时段提前规划
    state.riderTimeSlot = "auto";
    $("rider-time-select").value = "auto";
    updateSlotHintText("auto");

    bindGlobalEvents();
    renderQuickScenarioPills();
    renderDistrictChips();
    renderTraceDrawer();

    if (cfgResp?.jsApiKey) {
      try {
        await loadAmapJsApi(cfgResp.jsApiKey, cfgResp.securityJsCode, state.traceLogger);
        state.riderMap = new RiderMapEngine("rider-map", state.traceLogger);
        await state.riderMap.init([116.4535, 39.9082], 14.5);
      } catch (mapErr) {
        console.warn("AMap init warning:", mapErr);
      }
    } else {
      $("rider-map").innerHTML = `<div style="padding:32px;color:#6b5f54;line-height:1.8;">当前为静态预览模式，实时地图与全国实时接口需通过在线服务端（Vercel）或本地 <code>python server.py</code> 注入高德环境变量后启用；左侧 5 大北京试点街区数据与分析看板均可直接体验。</div>`;
    }

    const jw = getDistrictById("jianwai");
    if (jw) {
      state.riderPlanResult = solveLocalFallbackClusters(jw, state.riderVehicle, state.riderTimeSlot, false);
      state.weatherTarget = { adcode: jw.adcode || "110105", city: "北京", address: "国贸建外SOHO", lng: jw.center?.[0], lat: jw.center?.[1] };
      renderRiderPlanUI();
      try {
        state.riderMap?.renderRiderPlan(state.riderPlanResult, 0);
      } catch (renderErr) {
        console.warn("Initial map render warning:", renderErr);
      }
      // 优先拉取高德实时天气替代静态快照，仅在接口不可用或离线预览时回退到静态快照
      const liveOk = cfgResp?.hasServerKey !== false
        ? await fetchLiveWeather(state.weatherTarget, { reason: "首屏高德实时天气" })
        : false;
      if (!liveOk) {
        const snap = state.riderPlanResult.weather ? { ...state.riderPlanResult.weather, source: "snapshot" } : null;
        state.currentWeather = snap;
        updateWeatherBar(snap, false);
      }
    }
    startRealtimeTimers();
  } catch (err) {
    console.error("Bootstrap error:", err);
  }
}

function formatWeatherTimeBadge(weather) {
  const rt = String(weather?.reporttime || "").trim();
  const hhmm = rt.match(/\b(\d{2}:\d{2})/)?.[1] || "";
  if (weather?.source === "amap_live") {
    return hhmm ? `${hhmm}实况` : "高德实况";
  }
  if (weather?.source === "snapshot") {
    return "离线快照";
  }
  return hhmm ? `${hhmm}更新` : "";
}

function updateWeatherBar(weather, forcedIndoor = false) {
  const mainEl = $("weather-main");
  const tipEl = $("weather-tip");
  const barEl = document.querySelector(".weather-bar");
  if (!mainEl || !tipEl) return;

  if (weather) {
    state.currentWeather = weather;
  }
  const w = weather || state.currentWeather;

  const city = w?.city || "北京市";
  const wText = w?.weather || "晴";
  const temp = w?.temperature ?? "--";
  const windDir = w?.winddirection || "北";
  const windPow = w?.windpower || "≤3";
  let feels = w?.feels_like;
  if (feels == null && temp !== "--") {
    const tNum = Number(temp);
    const hNum = Number(w?.humidity ?? 40);
    if (Number.isFinite(tNum)) {
      feels = computeFeelsLikeClient(tNum, windPow, Number.isFinite(hNum) ? hNum : 40);
    }
  }

  const windStr = String(windPow).includes("级") ? `${windDir}风 ${windPow}` : `${windDir}风 ${windPow}级`;
  const feelsStr = feels != null ? `体感 ${feels}°C` : "";
  mainEl.textContent = `${city} · ${wText} ${temp}°C${feelsStr ? ` · ${feelsStr}` : ""} · ${windStr}`;

  const isColdOrBad = forcedIndoor || Boolean(w?.severe_alert);
  const baseTip = forcedIndoor
    ? "已开启优先室内歇脚（暖和/避雨）"
    : w?.weather_tip || (isColdOrBad ? "天冷风寒，已优先推荐暖和室内歇脚点" : "天气适宜，按顺路好停优先推荐");
  const timeBadge = formatWeatherTimeBadge(w);
  tipEl.textContent = timeBadge ? `${baseTip} · ${timeBadge}` : baseTip;
  tipEl.className = `weather-tip${isColdOrBad ? " warm-note" : ""}`;
  if (barEl) {
    barEl.title = w?.reporttime
      ? `高德天气发布时间：${w.reporttime}（点击立即刷新）`
      : "点击立即刷新高德实时天气";
  }
}

async function fetchLiveWeather(target, opts = {}) {
  const t = target || state.weatherTarget;
  if (!t) return false;
  if (state.weatherDebounceTimer) {
    clearTimeout(state.weatherDebounceTimer);
    state.weatherDebounceTimer = null;
  }
  const seq = ++state.weatherReqSeq; // 序号守卫：丢弃慢返回的过期地点天气，防止覆盖新地点
  const tipEl = $("weather-tip");
  if (opts.showLoading && tipEl) {
    tipEl.textContent = "正在同步高德实时天气...";
  }
  const params = new URLSearchParams();
  if (t.adcode) params.set("adcode", String(t.adcode));
  if (t.city) params.set("city", String(t.city));
  if (t.address) params.set("address", String(t.address));
  if (Number.isFinite(Number(t.lng)) && Number.isFinite(Number(t.lat))) {
    params.set("lng", String(t.lng));
    params.set("lat", String(t.lat));
  }
  params.set("_t", String(Date.now())); // 破除代理/浏览器缓存

  try {
    const resp = await fetch(`/api/amap/weather?${params.toString()}`, { cache: "no-store" });
    const data = await resp.json();
    if (seq !== state.weatherReqSeq) return false;
    if (data?.trace_logs?.length) {
      state.traceLogger.appendLive(data.trace_logs, opts.reason || "高德实时天气");
    }
    if (data?.ok && data.weather) {
      state.weatherTarget = {
        ...t,
        adcode: data.weather.adcode || t.adcode || "",
        city: data.weather.city || t.city || "",
      };
      state.weatherLastFetchedAt = Date.now();
      updateWeatherBar(data.weather, state.riderWeatherAlert);
      return true;
    }
  } catch (err) {
    console.warn("Live weather fetch warning:", err);
  }
  if (seq === state.weatherReqSeq && opts.showLoading && state.currentWeather) {
    updateWeatherBar(state.currentWeather, state.riderWeatherAlert);
  }
  return false;
}

function scheduleLocationWeatherSync(target, delayMs = 650, reason = "切换地点实时天气") {
  if (state.weatherDebounceTimer) clearTimeout(state.weatherDebounceTimer);
  state.weatherDebounceTimer = setTimeout(() => {
    state.weatherDebounceTimer = null;
    fetchLiveWeather(target, { reason });
  }, delayMs);
}

function startRealtimeTimers() {
  // 每 10 分钟按当前活跃地点自动刷新一次高德实时天气
  setInterval(() => {
    if (document.visibilityState === "visible") {
      fetchLiveWeather(state.weatherTarget, { reason: "定时同步高德实况" });
    }
  }, 10 * 60 * 1000);

  // 每分钟更新“按当前时间（自动）”时段提示，保持页面时间显示实时准确
  setInterval(() => {
    if (state.riderTimeSlot === "auto") {
      updateSlotHintText("auto");
    }
  }, 60 * 1000);

  // 切回浏览器标签页时若距上次同步超过 5 分钟，立即刷新实况天气
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (state.riderTimeSlot === "auto") updateSlotHintText("auto");
    if (Date.now() - state.weatherLastFetchedAt >= 5 * 60 * 1000) {
      fetchLiveWeather(state.weatherTarget, { reason: "切回前台同步实况" });
    }
  });
}

function bindGlobalEvents() {
  document.querySelectorAll(".view-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  $("open-trace-btn")?.addEventListener("click", () => {
    renderTraceDrawer();
    $("trace-drawer").classList.add("open");
  });
  $("close-trace-btn")?.addEventListener("click", () => $("trace-drawer").classList.remove("open"));
  $("trace-drawer")?.addEventListener("click", (e) => {
    if (e.target === $("trace-drawer")) $("trace-drawer").classList.remove("open");
  });
  $("export-trace-btn")?.addEventListener("click", () => state.traceLogger.exportJson());

  state.traceLogger.subscribe((logs) => {
    const countEl = $("trace-count-inline");
    if (countEl) countEl.textContent = String(logs.length);
    if ($("trace-drawer")?.classList.contains("open")) {
      renderTraceDrawer();
    }
  });

  $("btn-veh-ebike").addEventListener("click", () => {
    state.riderVehicle = "ebike";
    updateRiderVehicleUI();
  });
  $("btn-veh-tricycle").addEventListener("click", () => {
    state.riderVehicle = "tricycle";
    updateRiderVehicleUI();
  });
  $("rider-time-select").addEventListener("change", (e) => {
    state.riderTimeSlot = e.target.value;
    updateSlotHintText(state.riderTimeSlot);
  });
  $("rider-city-input").addEventListener("change", () => {
    const city = $("rider-city-input").value.trim();
    if (city) {
      state.riderExactCoords = null;
      scheduleLocationWeatherSync({ city }, 120, "切换城市实时天气"); // 改城市后立刻按新城市同步实况
    }
  });
  $("rider-addr-input").addEventListener("input", () => {
    state.riderExactCoords = null;
    const city = $("rider-city-input").value.trim();
    const address = $("rider-addr-input").value.trim();
    if (address.length >= 2) {
      scheduleLocationWeatherSync({ city, address }, 750, "输入地点实时天气");
    }
  });
  $("rider-addr-input").addEventListener("change", () => {
    const city = $("rider-city-input").value.trim();
    const address = $("rider-addr-input").value.trim();
    if (address || city) {
      scheduleLocationWeatherSync({ city, address }, 120, "切换地点实时天气");
    }
  });
  document.querySelector(".weather-bar")?.addEventListener("click", () => {
    fetchLiveWeather(state.weatherTarget, { reason: "手动刷新实时天气", showLoading: true });
  });
  $("btn-clear-dest").addEventListener("click", () => {
    $("rider-dest-input").value = "";
    $("rider-dest-input").focus();
  });
  $("btn-use-location").addEventListener("click", () => locateCurrentPosition());
  $("rider-weather-check").addEventListener("change", (e) => {
    state.riderWeatherAlert = e.target.checked;
    updateWeatherBar(state.currentWeather || state.riderPlanResult?.weather, state.riderWeatherAlert);
  });
  $("rider-plan-btn").addEventListener("click", () => executeLiveRiderPlan());

  $("sandbox-custom-btn").addEventListener("click", () => runCustomAreaAnalysis());
  $("sandbox-custom-addr").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runCustomAreaAnalysis();
  });

  // 沙盘端
  $("sandbox-time-select").addEventListener("change", (e) => {
    state.sandboxTimeSlot = e.target.value;
    refreshSandbox();
  });
  $("sandbox-veh-select").addEventListener("change", (e) => {
    state.sandboxVehicle = e.target.value;
    refreshSandbox();
  });
  $("sandbox-facility-select").addEventListener("change", (e) => {
    state.sandboxFacilityType = e.target.value;
    refreshSandbox();
  });
  $("slider-count").addEventListener("input", (e) => {
    state.sandboxNewCount = Number(e.target.value);
    $("val-count").textContent = `${state.sandboxNewCount} 个`;
    refreshSandbox();
  });
  $("slider-ride").addEventListener("input", (e) => {
    state.sandboxRideLimitMin = Number(e.target.value);
    $("val-ride").textContent = `${state.sandboxRideLimitMin} 分钟`;
    refreshSandbox();
  });
  $("slider-arterial").addEventListener("input", (e) => {
    state.sandboxArterialWeight = Number(e.target.value);
    $("val-arterial").textContent = `${state.sandboxArterialWeight}%`;
    refreshSandbox();
  });

  document.querySelectorAll("[data-layer]").forEach((cb) => {
    cb.addEventListener("change", (e) => {
      state.sandboxLayers[e.target.dataset.layer] = e.target.checked;
      refreshSandbox();
    });
  });

  $("canteen-filter-select").addEventListener("change", (e) => {
    state.canteenDistrictFilter = e.target.value;
    renderCanteenTable();
  });
  $("canteen-custom-btn").addEventListener("click", () => runCustomCanteenAnalysis());
  $("canteen-custom-addr").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runCustomCanteenAnalysis();
  });

  // 手机端两段式交互：输入态 <-> 舒展地图与推荐结果态 + 可折叠图例
  $("btn-mobile-back-input")?.addEventListener("click", () => {
    cancelVoiceRecognition();
    stopVoiceSpeak();
    setMobileRiderStage("input");
  });
  $("btn-mobile-show-map")?.addEventListener("click", () => setMobileRiderStage("result"));
  $("btn-mobile-legend")?.addEventListener("click", () => {
    const lg = $("rider-map-legend");
    if (!lg) return;
    const isOpen = lg.classList.toggle("legend-open");
    $("btn-mobile-legend").textContent = isOpen ? "收起图例" : "图例";
  });

  // 独立悬浮语音交互插件（调用浏览器原生中文语音识别 Web Speech API，按一下直接说话并自动规划）
  initVoicePlugin();
}

let sharedSpeechRec = null; // 复用单一识别实例，避免 iOS Safari / Android Chrome 多次 new 实例导致第二次收不到音
let voiceListening = false;
let voiceSessionSeq = 0; // 会话序号守卫：跨 iOS / Android / 桌面浏览器彻底屏蔽残留异步回调
let voiceSilenceTimer = null;

function clearVoiceTimers() {
  if (voiceSilenceTimer) {
    clearTimeout(voiceSilenceTimer);
    voiceSilenceTimer = null;
  }
}

function stopVoiceSpeak() {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch (_) {}
  }
}

function speakChinese(text) {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !text) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "zh-CN";
    utter.rate = 1.06;
    window.speechSynthesis.speak(utter);
  } catch (_) {}
}

function renderVoiceReadyButtons() {
  const bar = $("voice-action-bar");
  if (!bar) return;
  bar.classList.add("open");
  bar.innerHTML = `
    <button id="btn-voice-submit-now" class="voice-act-btn primary" type="button">说完了，立刻帮我搜</button>
    <button id="btn-voice-discard" class="voice-act-btn" type="button">清空重说</button>
  `;
  $("btn-voice-submit-now")?.addEventListener("click", () => {
    const val = ($("voice-live-input")?.value || "").trim();
    clearVoiceTimers();
    cancelVoiceRecognition();
    if (val) {
      applyVoiceCommandAndPlan(val);
    } else {
      $("voice-status-text").textContent = "还没识别到内容";
      $("voice-transcript").textContent = "可再点右下角按钮说话，或直接点上方输入框用手机键盘 🎤 听写后再点搜索。";
      $("voice-live-input")?.focus();
    }
  });
  $("btn-voice-discard")?.addEventListener("click", () => {
    cancelVoiceRecognition();
    const inp = $("voice-live-input");
    if (inp) inp.value = "";
    $("voice-status-text").textContent = "已清空，点右下角按钮重新说";
    $("voice-transcript").textContent = "也可以直接点上方框用手机键盘 🎤 语音听写";
  });
}

function initVoicePlugin() {
  const fab = $("btn-voice-fab");
  const bubble = $("voice-bubble");
  const closeBtn = $("btn-voice-close");
  const liveInput = $("voice-live-input");
  if (!fab || !bubble) return;

  liveInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const val = liveInput.value.trim();
      if (val) {
        cancelVoiceRecognition();
        applyVoiceCommandAndPlan(val);
      }
    }
  });

  closeBtn?.addEventListener("click", () => {
    cancelVoiceRecognition();
    stopVoiceSpeak();
    clearVoiceTimers();
    bubble.classList.remove("open");
  });

  fab.addEventListener("click", () => {
    if (voiceListening && sharedSpeechRec) {
      const existing = ($("voice-live-input")?.value || "").trim();
      cancelVoiceRecognition();
      if (existing) {
        applyVoiceCommandAndPlan(existing);
      } else {
        $("voice-status-text").textContent = "已停止录音，再点一下可重新说";
        renderVoiceReadyButtons();
      }
      return;
    }

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const isWeChat = /MicroMessenger/i.test(navigator.userAgent || "");
    bubble.classList.add("open");
    stopVoiceSpeak();
    clearVoiceTimers();
    if (liveInput) liveInput.value = "";
    renderVoiceReadyButtons();

    if (isWeChat) {
      $("voice-status-text").textContent = "微信内请用手机键盘 🎤 语音听写";
      $("voice-transcript").textContent = "微信内置浏览器限制网页直接调用语音接口。请点上方框用输入法自带 🎤 说话，再点「说完了，立刻帮我搜」；或点右上角 ⋯ 选择在系统浏览器打开。";
      liveInput?.focus();
      return;
    }

    if (!SpeechRec) {
      $("voice-status-text").textContent = "当前浏览器暂不支持网页直录";
      $("voice-transcript").textContent = "请直接点上方输入框，使用手机输入法自带 🎤 语音听写，再点“说完了，立刻帮我搜”。";
      liveInput?.focus();
      return;
    }

    // 关键：复用单一 SpeechRec 实例，并在用户点击同步调用栈内直接 start()
    const sid = ++voiceSessionSeq;
    startVoiceSessionSync(SpeechRec, sid);
  });
}

function startVoiceSessionSync(SpeechRec, sid) {
  if (sid !== voiceSessionSeq) return;
  const fab = $("btn-voice-fab");
  const liveInput = $("voice-live-input");
  try {
    if (!sharedSpeechRec) {
      sharedSpeechRec = new SpeechRec();
      sharedSpeechRec.lang = "zh-CN";
      sharedSpeechRec.interimResults = true;
      sharedSpeechRec.continuous = false;
      sharedSpeechRec.maxAlternatives = 1;
    }
    const rec = sharedSpeechRec;
    let latestText = "";
    let submitted = false;
    let started = false;
    // 看门狗：国行安卓（如 OPPO/华为/小米）+ Chrome 若缺少 Google 语音服务，rec.start() 常既不触发 onstart 也不触发 onerror；
    // 1.5 秒内未唤起时自动切为手机键盘 🎤 听写引导，避免用户觉得按钮坏了。
    const startWatchdog = setTimeout(() => {
      if (started || sid !== voiceSessionSeq) return;
      voiceListening = false;
      sharedSpeechRec = null;
      fab.classList.remove("listening");
      $("voice-fab-label").textContent = "语音说需求";
      $("voice-status-text").textContent = "当前浏览器无法直连网页语音服务";
      $("voice-transcript").textContent = "安卓 Chrome 网页直录依赖 Google 语音服务。请直接点上方输入框，按手机输入法自带的 🎤 麦克风键说话，说完点“说完了，立刻帮我搜”即可！";
      renderVoiceReadyButtons();
      liveInput?.focus();
    }, 1500);

    const triggerSubmitOnce = () => {
      const finalTxt = (latestText || liveInput?.value || "").trim();
      if (submitted || !finalTxt || sid !== voiceSessionSeq) return;
      submitted = true;
      clearTimeout(startWatchdog);
      clearVoiceTimers();
      applyVoiceCommandAndPlan(finalTxt);
    };

    rec.onstart = () => {
      if (sid !== voiceSessionSeq) return;
      started = true;
      clearTimeout(startWatchdog);
      voiceListening = true;
      fab.classList.add("listening");
      $("voice-fab-label").textContent = "正在听...点此结束";
      $("voice-status-text").textContent = "🎤 正在听您说（说完停顿 1 秒自动搜）";
      $("voice-transcript").textContent = "说完自动搜索，也可直接点上方框微调或用键盘 🎤 听写";
      renderVoiceReadyButtons();
    };

    rec.onresult = (ev) => {
      if (sid !== voiceSessionSeq) return;
      let txt = "";
      let isFinal = false;
      for (let i = 0; i < ev.results.length; i++) {
        const seg = (ev.results[i][0]?.transcript || "").trim();
        if (ev.results[i].isFinal) isFinal = true;
        if (!seg) continue;
        // 兼容 Android Chrome 常见的累积重复片段 bug（避免把同一句话拼两遍）
        if (txt && seg.startsWith(txt)) {
          txt = seg;
        } else if (!txt.endsWith(seg)) {
          txt += seg;
        }
      }
      latestText = txt.trim();
      if (latestText) {
        if (liveInput) liveInput.value = latestText;
        $("voice-transcript").textContent = "已识别到内容，停顿 1 秒自动帮您搜索";
        if (voiceSilenceTimer) clearTimeout(voiceSilenceTimer);
        voiceSilenceTimer = setTimeout(() => {
          // 仅在尚未自然结束时调用 stop()，避免过早打断导致底层会话异常
          if (voiceListening) {
            try { rec.stop(); } catch (_) {}
          }
          triggerSubmitOnce();
        }, isFinal ? 500 : 1400);
      }
    };

    rec.onerror = (ev) => {
      if (sid !== voiceSessionSeq) return;
      const failedBeforeStart = !started;
      started = true;
      clearTimeout(startWatchdog);
      clearVoiceTimers();
      voiceListening = false;
      fab.classList.remove("listening");
      $("voice-fab-label").textContent = "语音说需求";
      if (latestText) {
        triggerSubmitOnce();
        return;
      }
      // 出现底层引擎异常时清空旧实例，确保下一次点击全新创建
      sharedSpeechRec = null;
      if (failedBeforeStart && (ev.error === "aborted" || ev.error === "service-not-allowed")) {
        $("voice-status-text").textContent = "当前浏览器未开启网页直录";
        $("voice-transcript").textContent = "安卓 Chrome 网页直录需依赖 Google 语音服务。请直接点上方输入框，按手机键盘自带的 🎤 麦克风键说话，再点「说完了，立刻帮我搜」！";
        renderVoiceReadyButtons();
        liveInput?.focus();
        return;
      }
      const msgMap = {
        "not-allowed": "未获得麦克风权限，请在浏览器地址栏允许麦克风，或直接点上方框用键盘 🎤 语音听写。",
        "no-speech": "刚才没有收到声音，可再点按钮重说，或点上方框用手机键盘 🎤 听写。",
        aborted: "麦克风刚才正在切换，请再点一下按钮，或直接点上方框用手机键盘 🎤 听写。",
        network: "浏览器语音服务暂不可用，请直接点上方框用手机键盘 🎤 听写后点搜索。",
      };
      $("voice-status-text").textContent = "语音暂未收到内容";
      $("voice-transcript").textContent = msgMap[ev.error] || `语音识别中断（${ev.error}），请重试或点上方框用键盘 🎤 听写。`;
      renderVoiceReadyButtons();
    };

    rec.onend = () => {
      if (sid !== voiceSessionSeq) return;
      clearTimeout(startWatchdog);
      voiceListening = false;
      fab.classList.remove("listening");
      $("voice-fab-label").textContent = "语音说需求";
      if (latestText) {
        triggerSubmitOnce();
      }
    };

    rec.start();
  } catch (err) {
    if (sid !== voiceSessionSeq) return;
    // 若捕获 InvalidStateError（旧会话尚未彻底收尾），重置实例并友好提示，绝不卡死
    try { sharedSpeechRec?.stop(); } catch (_) {}
    sharedSpeechRec = null;
    voiceListening = false;
    fab.classList.remove("listening");
    $("voice-fab-label").textContent = "语音说需求";
    $("voice-status-text").textContent = "麦克风刚收尾，请再点一下";
    $("voice-transcript").textContent = "也可以直接点上方输入框用手机键盘自带 🎤 语音听写，再点“说完了，立刻帮我搜”。";
    renderVoiceReadyButtons();
  }
}

function cancelVoiceRecognition() {
  voiceSessionSeq += 1;
  clearVoiceTimers();
  if (sharedSpeechRec && voiceListening) {
    try {
      sharedSpeechRec.stop();
    } catch (_) {}
  }
  voiceListening = false;
  $("btn-voice-fab")?.classList.remove("listening");
  const lbl = $("voice-fab-label");
  if (lbl) lbl.textContent = "语音说需求";
}

function applyVoiceCommandAndPlan(spokenText) {
  // 纠正语音识别高频同音误字（如“换个店”->“换个电”）
  const q = spokenText
    .replace(/[。！？，,\s]+$/g, "")
    .replace(/换个店/g, "换个电")
    .replace(/充个店/g, "充个电")
    .replace(/换垫/g, "换电")
    .replace(/喝热睡/g, "喝热水")
    .trim();
  if (!q) return;

  const cities = ["北京", "上海", "杭州", "深圳", "广州", "成都", "南京", "武汉", "西安", "苏州", "天津", "重庆"];
  const hitCity = cities.find((c) => q.includes(c));
  if (hitCity) $("rider-city-input").value = hitCity;

  if (["快递", "三轮", "派件", "装卸"].some((k) => q.includes(k))) {
    state.riderVehicle = "tricycle";
    updateRiderVehicleUI();
  } else if (["外卖", "送餐", "骑手"].some((k) => q.includes(k))) {
    state.riderVehicle = "ebike";
    updateRiderVehicleUI();
  }

  if (["天冷", "好冷", "太冷", "下雨", "暴雨", "下雪", "歇脚", "喝热水", "暖和", "避雨", "避寒"].some((k) => q.includes(k))) {
    state.riderWeatherAlert = true;
    $("rider-weather-check").checked = true;
  }

  // 支持“我在A之后要去B / 从A到B / 下一站去B”，严格截断后续口语并兼容空格
  const stopDest = [
    "地方", "地儿", "哪儿", "哪里", "休整", "休息", "换电", "换个", "充电",
    "吃饭", "吃顿", "喝水", "热水", "歇脚", "厕所", "卫生间", "顺路",
    "附近", "周边", "现在", "天冷", "很冷", "有点", "想", "找", "买", "办",
  ];
  const destMatch = q.match(/(?:(?:休整后|修正后|休息后|换电后|吃完后|之后|然后|接着|待会儿|待会|一会儿|顺路|还要|准备|打算)[\s，,、]*)?(?:我要去|要去|下一站去|下一站是|下一站到|前往|去|到)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|送东西|送文件|快递|外卖|办事|跑单|接单|附近|周边|一带|那边|那里|想|顺路|还要|我要|帮我|然后|找|换|吃|喝|歇|休|上|,|，|。|\s|$)/);
  let destFound = "";
  if (destMatch && destMatch[1]) {
    const cleanDest = destMatch[1].trim().replace(/(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|快递|外卖|跑单|附近|周边)+$/, "");
    if (cleanDest.length >= 2 && !stopDest.some((w) => cleanDest.includes(w))) {
      destFound = cleanDest;
      $("rider-dest-input").value = destFound;
    } else {
      $("rider-dest-input").value = "";
    }
  } else {
    $("rider-dest-input").value = "";
  }

  const oriMatch = q.match(/(?:我现在在|目前在|现在在|我在|刚在|定位到|从|在)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:然后|现在|今天|刚才|这边|这里|待会儿|待会|一会儿|之后|顺路|要去|去|到|前往|准备|打算|因为|有点|太冷|好冷|天冷|下雨|下雪|我要|我想|想找|送快递|送外卖|取快递|派件|送餐|送单|送完|跑完|跑单|附近|周边|一带|刚|找|想|开|剩|有|的|,|，|。|\s|$)/);
  const stopOri = ["外卖", "快递", "附近", "周边", "这里", "北京", "上海", "杭州"];
  if (oriMatch && oriMatch[1] && !stopOri.includes(oriMatch[1]) && oriMatch[1] !== destFound) {
    $("rider-addr-input").value = oriMatch[1].trim();
    state.riderExactCoords = null;
  }

  const ttsEnabled = Boolean($("voice-tts-check")?.checked);
  $("rider-query-input").value = q;
  $("voice-bubble")?.classList.add("open");
  $("voice-status-text").textContent = destFound
    ? `已识别顺路：${$("rider-addr-input").value} → ${destFound}，正在规划...`
    : "已识别，正在为您自动规划路线...";
  const bar = $("voice-action-bar");
  if (bar) {
    bar.innerHTML = "";
    bar.classList.remove("open");
  }
  executeLiveRiderPlan({ fromVoice: true, tts: ttsEnabled });
}

function handleVoicePlanComplete(res, ttsEnabled) {
  const c0 = res?.clusters?.[0];
  const bubble = $("voice-bubble");
  const bar = $("voice-action-bar");
  if (!c0 || !bubble || !bar) return;

  const a = c0.anchor;
  const distM = c0.route?.ride_distance_m ?? c0.straight_m ?? 500;
  const durMin = c0.route?.ride_duration_min ?? 3;
  const foodCnt = (c0.foods || []).length;
  const dest = res.destination;
  const enr = c0.enroute_summary;
  const effSlot = getEffectiveTimeSlot(res.intent?.time_slot || state.riderTimeSlot);
  const careText = res.intent?.safety_care || SLOT_HINTS[effSlot] || "";
  const navUrl = `https://uri.amap.com/navigation?to=${a.lng},${a.lat},${encodeURIComponent(a.name)}&mode=ride&coordinate=gaode&callnative=1`;

  const enrouteTalk = dest && enr ? `，休整后前往${dest.name}仅多绕${enr.added_detour_m}米` : "";
  const speechText = `已为您找到最顺路补给点：${a.name}，骑行约${distM}米，大约${durMin}分钟${enrouteTalk}，附近有${foodCnt}家实惠快餐。${careText}`;

  if (ttsEnabled) {
    speakChinese(speechText);
  }

  bubble.classList.add("open");
  $("voice-status-text").textContent = ttsEnabled ? "🔊 已为您语音播报（由您自主选择是否导航）" : "已为您在地图上标出推荐路线";
  $("voice-transcript").textContent = dest && enr
    ? `顺路推荐：${a.name}（去 ${dest.name} 仅多绕 +${enr.added_detour_m}m）`
    : `主推：${a.name}（约 ${distM} 米 · ${durMin} 分钟）`;
  bar.classList.add("open");
  bar.innerHTML = `
    <a class="voice-act-btn primary" href="${navUrl}" target="_blank" rel="noopener">去高德地图导航 ↗</a>
    <button id="btn-voice-read-aloud" class="voice-act-btn" type="button">${ttsEnabled ? "停止播报" : "🔊 朗读结果"}</button>
    <button id="btn-voice-dismiss" class="voice-act-btn" type="button">收起</button>
  `;
  let isReading = ttsEnabled;
  $("btn-voice-read-aloud")?.addEventListener("click", () => {
    if (isReading) {
      stopVoiceSpeak();
      isReading = false;
      $("btn-voice-read-aloud").textContent = "🔊 朗读结果";
      $("voice-status-text").textContent = "已停止播报";
    } else {
      speakChinese(speechText);
      isReading = true;
      $("btn-voice-read-aloud").textContent = "停止播报";
      $("voice-status-text").textContent = "🔊 正在朗读推荐结果";
    }
  });
  $("btn-voice-dismiss")?.addEventListener("click", () => {
    stopVoiceSpeak();
    bubble.classList.remove("open");
  });
}

function setMobileRiderStage(stage) {
  const sec = $("view-rider");
  if (!sec) return;
  sec.classList.toggle("mobile-stage-input", stage === "input");
  sec.classList.toggle("mobile-stage-result", stage === "result");
  if (stage === "result") {
    const res = state.riderPlanResult;
    const roleLabel = (res?.intent?.vehicle_mode || state.riderVehicle) === "tricycle" ? "快递员" : "外卖员";
    const oriName = res?.origin?.name || $("rider-addr-input")?.value?.trim() || "当前区域";
    const destName = res?.destination?.name;
    const sumEl = $("mobile-result-summary");
    if (sumEl) {
      sumEl.textContent = destName ? `${oriName} → ${destName} · ${roleLabel}` : `${oriName} · ${roleLabel}`;
    }
    if (window.innerWidth <= 980) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      // 等地图容器从隐藏切为 50vh 可见后再重绘并自适应缩放，避免高德底图留白
      setTimeout(() => {
        try {
          if (state.riderMap && state.riderPlanResult) {
            state.riderMap.renderRiderPlan(state.riderPlanResult, state.riderSelectedIdx || 0);
          }
        } catch (_) {}
      }, 90);
    }
  } else if (window.innerWidth <= 980) {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
}

async function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll(".view-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  document.querySelectorAll(".view-panel").forEach((p) => p.classList.toggle("active", p.id === `view-${viewName}`));

  if (viewName === "sandbox") {
    if (!state.sandboxMap && window.AMap) {
      state.sandboxMap = new RiderMapEngine("sandbox-map", state.traceLogger);
      const d = getDistrictById(state.sandboxDistrictId);
      await state.sandboxMap.init(d?.center || [116.4535, 39.9082], 14.5);
    }
    setTimeout(() => {
      state.sandboxMap?.map?.resize();
      refreshSandbox();
    }, 60);
  } else if (viewName === "rider") {
    setTimeout(() => state.riderMap?.map?.resize(), 60);
  } else if (viewName === "overview") {
    setTimeout(() => renderOverviewDashboard(), 60);
  }
}

function updateRiderVehicleUI() {
  $("btn-veh-ebike").className = `seg-btn${state.riderVehicle === "ebike" ? " active" : ""}`;
  $("btn-veh-tricycle").className = `seg-btn${state.riderVehicle === "tricycle" ? " active" : ""}`;
}

function renderQuickScenarioPills() {
  const wrap = $("quick-pills-wrap");
  wrap.innerHTML = "";
  QUICK_SCENARIOS.forEach((sc) => {
    const btn = document.createElement("button");
    btn.className = "quick-pill";
    btn.type = "button";
    btn.textContent = sc.label;
    btn.addEventListener("click", () => {
      state.riderVehicle = sc.vehicle;
      state.riderTimeSlot = sc.timeSlot;
      state.riderWeatherAlert = sc.weather;
      updateRiderVehicleUI();
      $("rider-time-select").value = sc.timeSlot;
      updateSlotHintText(sc.timeSlot);
      $("rider-weather-check").checked = sc.weather;
      $("rider-city-input").value = sc.city;
      $("rider-addr-input").value = sc.address;
      $("rider-dest-input").value = sc.destination || "";
      $("rider-query-input").value = sc.query;
      state.riderExactCoords = null;
      executeLiveRiderPlan();
    });
    wrap.appendChild(btn);
  });
}

async function locateCurrentPosition() {
  const btn = $("btn-use-location");
  btn.disabled = true;
  btn.textContent = "📍 正在定位...";

  const applyLoc = (info) => {
    if (info?.city) $("rider-city-input").value = info.city;
    if (info?.address) $("rider-addr-input").value = info.address;
    if (info?.lng && info?.lat) {
      state.riderExactCoords = { lng: info.lng, lat: info.lat, adcode: info.adcode || "", name: info.address || "当前位置" };
    }
    if (info?.trace_logs?.length) {
      state.traceLogger.appendLive(info.trace_logs, "当前位置解析");
    }
    // 定位成功后立即按真实定位区县同步高德实况天气
    fetchLiveWeather(
      { adcode: info?.adcode || "", lng: info?.lng, lat: info?.lat, city: info?.city || "", address: info?.address || "" },
      { reason: "当前定位实时天气", showLoading: true }
    );
    btn.disabled = false;
    btn.textContent = "📍 已定位当前位置";
    setTimeout(() => {
      btn.textContent = "📍 使用当前位置";
    }, 2200);
  };

  const fallbackIp = async () => {
    try {
      const r = await fetch("/api/amap/ip").then((x) => x.json());
      if (r?.ok) {
        applyLoc(r);
        return;
      }
    } catch (_) {}
    btn.disabled = false;
    btn.textContent = "📍 定位受限，请手动输入";
    setTimeout(() => {
      btn.textContent = "📍 使用当前位置";
    }, 2500);
  };

  if (!navigator.geolocation) {
    await fallbackIp();
    return;
  }

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      try {
        const lng = pos.coords.longitude;
        const lat = pos.coords.latitude;
        const r = await fetch(`/api/amap/regeo?lng=${lng}&lat=${lat}`).then((x) => x.json());
        if (r?.ok) {
          applyLoc(r);
        } else {
          await fallbackIp();
        }
      } catch (_) {
        await fallbackIp();
      }
    },
    async () => {
      await fallbackIp();
    },
    { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
  );
}

async function executeLiveRiderPlan(voiceOpts = {}) {
  const btn = $("rider-plan-btn");
  btn.disabled = true;
  btn.textContent = "正在为你查找顺路补给点...";

  const effectiveSlot = getEffectiveTimeSlot(state.riderTimeSlot);
  const payload = {
    city: $("rider-city-input").value.trim() || "北京",
    address: $("rider-addr-input").value.trim(),
    destination: $("rider-dest-input").value.trim(),
    query: $("rider-query-input").value.trim(),
    vehicle_mode: state.riderVehicle,
    time_slot: effectiveSlot,
    weather_alert: state.riderWeatherAlert,
  };
  if (state.riderExactCoords) {
    payload.lng = state.riderExactCoords.lng;
    payload.lat = state.riderExactCoords.lat;
    payload.adcode = state.riderExactCoords.adcode;
    payload.location_name = state.riderExactCoords.name;
    payload.use_exact_coords = true;
  }

  let liveData = null;
  try {
    const resp = await fetch("/api/agent/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (data?.ok && data.clusters?.length) {
      liveData = data;
    }
  } catch (err) {
    console.warn("Live API fallback triggered:", err);
  }

  if (liveData) {
    state.riderPlanResult = liveData;
    state.riderSelectedIdx = 0;
    if (liveData.trace_logs?.length) {
      state.traceLogger.appendLive(liveData.trace_logs, "顺路补给实时规划");
    }
    if (state.weatherDebounceTimer) {
      clearTimeout(state.weatherDebounceTimer);
      state.weatherDebounceTimer = null;
    }
    state.weatherTarget = {
      adcode: liveData.origin?.adcode || liveData.weather?.adcode || "",
      city: liveData.origin?.city || payload.city,
      address: liveData.origin?.name || payload.address,
      lng: liveData.origin?.lng,
      lat: liveData.origin?.lat,
    };
    if (liveData.weather?.source === "amap_live") {
      state.weatherReqSeq += 1; // 防止旧地点的在途天气请求晚到并覆盖最新规划天气
      state.weatherLastFetchedAt = Date.now();
      updateWeatherBar(liveData.weather, state.riderWeatherAlert);
    } else {
      // 规划主请求中若天气子查询偶发限流，单独补拉一次实时天气确保准确
      fetchLiveWeather(state.weatherTarget, { reason: "补拉高德实时天气" });
    }
    renderRiderPlanUI();
    try {
      state.riderMap?.renderRiderPlan(liveData, 0);
    } catch (mapErr) {
      console.warn("Map render warning:", mapErr);
    }
  } else {
    const hintText = `${payload.address} ${payload.query}`;
    const matchedDistrict =
      (state.dataset?.districts || []).find((x) => hintText.includes(x.name.replace(/街道|镇/, ""))) ||
      getDistrictById("jianwai");
    state.riderPlanResult = solveLocalFallbackClusters(
      matchedDistrict,
      state.riderVehicle,
      state.riderTimeSlot,
      state.riderWeatherAlert
    );
    state.riderSelectedIdx = 0;
    const fallbackWeather = state.riderPlanResult.weather ? { ...state.riderPlanResult.weather, source: "snapshot" } : null;
    updateWeatherBar(fallbackWeather, state.riderWeatherAlert);
    renderRiderPlanUI();
    try {
      state.riderMap?.renderRiderPlan(state.riderPlanResult, 0);
    } catch (_) {}
  }

  btn.disabled = false;
  btn.textContent = "帮我找顺路补给点";
  setMobileRiderStage("result");
  if (voiceOpts?.fromVoice && state.riderPlanResult?.clusters?.length) {
    handleVoicePlanComplete(state.riderPlanResult, Boolean(voiceOpts.tts));
  }
}

function renderRiderPlanUI() {
  const res = state.riderPlanResult;
  if (!res) return;

  const b = res.baseline || {};
  const roleLabel = res.intent?.vehicle_mode === "tricycle" ? "快递员" : "外卖员";
  const dest = res.destination;
  const topCluster = res.clusters?.[state.riderSelectedIdx] || res.clusters?.[0];
  const enr = topCluster?.enroute_summary;
  const effSlot = getEffectiveTimeSlot(res.intent?.time_slot || state.riderTimeSlot);
  const careText = res.intent?.safety_care || SLOT_HINTS[effSlot] || "";
  const safetyCareHtml = careText
    ? `<div class="safety-care-banner">${escapeHtml(careText)}</div>`
    : "";
  const slotNoteHtml = "";

  if (dest && enr) {
    $("rider-baseline-box").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong style="color:#9c5330;">沿途顺路规划：${escapeHtml(res.origin?.name || "")} → ${escapeHtml(dest.name)}</strong>
        <span style="font-size:11.5px;color:#84796e;">${roleLabel}</span>
      </div>
      <div class="saving-grid">
        <div class="saving-cell">
          <strong>多绕 +${enr.added_detour_m} 米</strong>
          <span>直达 ${enr.direct_m}m → 途经 ${enr.via_stop_m}m</span>
        </div>
        <div class="saving-cell">
          <strong>仅多花 +${enr.added_detour_min} 分</strong>
          <span>全程骑行约 ${enr.via_stop_min} 分钟</span>
        </div>
        <div class="saving-cell">
          <strong>少跑 ${b.saved_distance_m ?? 600} 米</strong>
          <span>对比分开找三处</span>
        </div>
      </div>
      ${slotNoteHtml}${safetyCareHtml}
    `;
  } else {
    $("rider-baseline-box").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <strong style="color:#9c5330;">顺路一次搞定 · 对比分开跑约省下</strong>
        <span style="font-size:11.5px;color:#84796e;">${escapeHtml(res.origin?.name || "")} · ${roleLabel}</span>
      </div>
      <div class="saving-grid">
        <div class="saving-cell">
          <strong>少跑 ${b.saved_distance_m ?? 600} 米</strong>
          <span>少绕路 ${b.saved_distance_pct ?? 35}%</span>
        </div>
        <div class="saving-cell">
          <strong>省 ${b.saved_time_min ?? 4.5} 分钟</strong>
          <span>一次停车全搞定</span>
        </div>
        <div class="saving-cell">
          <strong>省电减碳 ${b.saved_co2_g_per_trip ?? 10} g</strong>
          <span>少跑更省续航</span>
        </div>
      </div>
      ${slotNoteHtml}${safetyCareHtml}
    `;
  }

  const topNavWrap = $("rider-top-nav-wrap");
  if (topNavWrap) {
    if (topCluster?.anchor) {
      const ta = topCluster.anchor;
      const topNavUrl = `https://uri.amap.com/navigation?to=${ta.lng},${ta.lat},${encodeURIComponent(ta.name)}&mode=ride&coordinate=gaode&callnative=1`;
      const subText = dest && enr
        ? `顺路先停：${escapeHtml(ta.name)} → 再往 ${escapeHtml(dest.name)}（仅多绕 +${enr.added_detour_m}米）`
        : `前往：${escapeHtml(ta.name)}（约 ${topCluster.route?.ride_distance_m ?? topCluster.straight_m} 米 · ${topCluster.route?.ride_duration_min ?? 3} 分钟）`;
      topNavWrap.innerHTML = `
        <a class="big-amap-nav-btn" href="${topNavUrl}" target="_blank" rel="noopener">
          <div>
            <div>🧭 打开高德地图骑行导航 ↗</div>
            <span class="big-amap-nav-sub">${subText}</span>
          </div>
        </a>
      `;
    } else {
      topNavWrap.innerHTML = "";
    }
  }

  const listWrap = $("rider-clusters-wrap");
  listWrap.innerHTML = "";
  const catNames = { swap: "换电/充电", toilet: "公共厕所", station: "歇脚驿站" };

  (res.clusters || []).forEach((c, idx) => {
    const card = document.createElement("div");
    card.className = `cluster-card${idx === state.riderSelectedIdx ? " selected" : ""}`;
    const parkHint = formatParkingHint(c.parking_safety || 0.75, c.road_tier, res.intent?.vehicle_mode);
    const parkCls = (c.parking_safety || 0.75) >= 0.78 ? "tag-sage" : (c.parking_safety || 0.75) >= 0.55 ? "tag-warm" : "tag-rose";

    // 核心配套（换电、公厕、驿站）
    const facilitiesHtml = ["swap", "toilet", "station"]
      .filter((cat) => c.members?.[cat])
      .map((cat) => {
        const p = c.members[cat];
        const distTxt = p.walk_from_anchor_m != null ? `步行约 ${p.walk_from_anchor_m} 米` : "主停靠点";
        return `<div class="facility-row"><span><b>${catNames[cat]}</b> · ${escapeHtml(p.name)}</span><span style="color:#3b7660;white-space:nowrap;">${distTxt}</span></div>`;
      })
      .join("");

    // 200m 步行圈及附近至少 3 家实惠快餐
    const foodList = c.foods?.length ? c.foods.slice(0, 3) : c.members?.food ? [c.members.food] : [];
    const foodsHtml = foodList
      .map((f) => {
        const priceTxt = f.avg_cost ? `人均约 ¥${f.avg_cost}` : "平价快餐";
        const walkTxt = f.walk_from_anchor_m != null ? `步行 ${f.walk_from_anchor_m}m` : "就在旁边";
        const offerHtml = f.rider_offer ? `<div class="food-offer-badge">${escapeHtml(f.rider_offer)}</div>` : "";
        return `
          <div class="food-item">
            <div class="food-item-top">
              <span><b>${escapeHtml(f.name)}</b> <span style="color:#6b7280;font-size:11px;">(${priceTxt})</span></span>
              <span style="color:#3b7660;font-size:11.5px;white-space:nowrap;">${walkTxt}</span>
            </div>
            ${offerHtml}
          </div>`;
      })
      .join("");

    const navUrl = `https://uri.amap.com/navigation?to=${c.anchor.lng},${c.anchor.lat},${encodeURIComponent(c.anchor.name)}&mode=ride&coordinate=gaode`;
    const nextLegHtml = dest && c.route_to_dest
      ? `<a class="nav-link-btn" style="margin-left:6px;background:#f1f5f7;color:#486f8c;" target="_blank" rel="noopener" href="https://uri.amap.com/navigation?from=${c.anchor.lng},${c.anchor.lat},${encodeURIComponent(c.anchor.name)}&to=${dest.lng},${dest.lat},${encodeURIComponent(dest.name)}&mode=ride&coordinate=gaode">休整后去${escapeHtml(dest.name)} ↗</a>`
      : "";
    const enrouteMeta = dest && c.enroute_summary
      ? `去补给点 <b>${c.route?.ride_distance_m} 米（${c.route?.ride_duration_min}分）</b> → 再去${escapeHtml(dest.name)} <b>${c.route_to_dest?.ride_distance_m} 米（${c.route_to_dest?.ride_duration_min}分）</b> · 顺路仅多绕 <b>+${c.enroute_summary.added_detour_m} 米</b>`
      : `骑行约 <b>${c.route?.ride_distance_m || c.straight_m} 米</b> · <b>${c.route?.ride_duration_min || 3} 分钟</b> · ${escapeHtml(c.road_tier)}`;

    const anchorReasonTag = c.anchor_reason
      ? `<span class="tag tag-warm">${escapeHtml(c.anchor_reason)}</span>`
      : "";

    card.innerHTML = `
      <div class="cluster-head">
        <div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <span class="tag ${idx === 0 ? "tag-sage" : "tag-neutral"}">${idx === 0 ? (dest ? "最顺路沿途推荐" : "最顺路推荐") : `备选 ${idx + 1}`}</span>
            ${anchorReasonTag}
            <span class="tag ${parkCls}">${escapeHtml(parkHint)}</span>
          </div>
          <div class="cluster-title">${escapeHtml(c.anchor.name)}</div>
          <div class="cluster-meta">${enrouteMeta}</div>
        </div>
      </div>
      <div class="facility-grid">${facilitiesHtml}</div>
      <div class="food-box">
        <div class="food-box-title">周边实惠快餐推荐（优先 200m 步行圈内）</div>
        ${foodsHtml || `<div style="font-size:12px;color:#6b7280;">附近暂无匹配快餐信息</div>`}
      </div>
      <div style="display:flex;flex-wrap:wrap;align-items:center;">
        <a class="nav-link-btn" target="_blank" rel="noopener" href="${navUrl}">${dest ? "先导航去补给点 ↗" : "高德导航去这里 ↗"}</a>
        ${nextLegHtml}
      </div>
    `;

    card.addEventListener("click", (e) => {
      if (e.target.tagName === "A") return;
      state.riderSelectedIdx = idx;
      renderRiderPlanUI();
      state.riderMap?.renderRiderPlan(res, idx);
    });
    listWrap.appendChild(card);
  });

  // 地图悬浮 KPI：顺路模式显示顺路多绕距离 + 全程骑行 + 停靠条件
  const top = res.clusters?.[state.riderSelectedIdx];
  if (top && dest && top.enroute_summary) {
    $("rider-map-kpi").innerHTML = `
      <div class="map-kpi-card"><div class="map-kpi-label">顺路仅多绕</div><div class="map-kpi-val" style="color:#547c5d;">+${top.enroute_summary.added_detour_m} 米</div></div>
      <div class="map-kpi-card"><div class="map-kpi-label">A→停→B 全程</div><div class="map-kpi-val">约 ${top.enroute_summary.via_stop_min} 分钟</div></div>
      <div class="map-kpi-card"><div class="map-kpi-label">停靠条件</div><div class="map-kpi-val">${escapeHtml(formatParkingHint(top.parking_safety || 0.75, top.road_tier, res.intent?.vehicle_mode))}</div></div>
    `;
  } else {
    $("rider-map-kpi").innerHTML = top
      ? `
        <div class="map-kpi-card"><div class="map-kpi-label">骑行距离</div><div class="map-kpi-val">${top.route?.ride_distance_m} 米</div></div>
        <div class="map-kpi-card"><div class="map-kpi-label">骑行用时</div><div class="map-kpi-val">约 ${top.route?.ride_duration_min} 分钟</div></div>
        <div class="map-kpi-card"><div class="map-kpi-label">停靠条件</div><div class="map-kpi-val">${escapeHtml(formatParkingHint(top.parking_safety || 0.75, top.road_tier, res.intent?.vehicle_mode))}</div></div>
      `
      : "";
  }
}

// ======================================================
// 视图二：街区规划沙盘
// ======================================================
async function runCustomAreaAnalysis() {
  const addr = $("sandbox-custom-addr").value.trim();
  const city = $("sandbox-custom-city").value.trim() || "北京";
  const radiusM = Number($("sandbox-custom-radius").value) || 1500;
  if (!addr) {
    $("sandbox-custom-addr").focus();
    return;
  }

  const btn = $("sandbox-custom-btn");
  btn.disabled = true;
  btn.textContent = "正在采集该区域设施...";

  try {
    const resp = await fetch("/api/sandbox/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ city, address: addr, radius_m: radiusM }),
    });
    const data = await resp.json();
    if (data?.ok && data.district) {
      const dist = data.district;
      state.customDistricts[dist.id] = dist;
      state.sandboxDistrictId = dist.id;
      if (data.trace_logs?.length) {
        state.traceLogger.appendLive(data.trace_logs, `自定义区域选址评估(${dist.name})`);
      }
      if (data.weather) {
        state.weatherTarget = { adcode: dist.adcode || data.weather.adcode || "", city: dist.district, address: dist.name, lng: dist.center?.[0], lat: dist.center?.[1] };
        if (data.weather.source === "amap_live") {
          state.weatherLastFetchedAt = Date.now();
          updateWeatherBar(data.weather, false);
        } else {
          fetchLiveWeather(state.weatherTarget, { reason: "补拉评估区实时天气" });
        }
      }
      // 取消固定5试点的高亮，并把新评估区加为一个可切换临时标签
      renderDistrictChips();
      refreshSandbox();
    } else {
      alert(data?.error || "未能找到该地点，请换个更明确的路名或商圈名试试。");
    }
  } catch (err) {
    console.warn("Custom area analyze failed:", err);
    alert("实时区域采集遇到网络波动，请稍后再试。");
  } finally {
    btn.disabled = false;
    btn.textContent = "实时评估该区域";
  }
}

function renderDistrictChips() {
  const wrap = $("district-tabs-wrap");
  const selectEl = $("canteen-filter-select");
  wrap.innerHTML = "";
  const allDistricts = [
    ...(state.dataset?.districts || []),
    ...Object.values(state.customDistricts || {}),
  ];
  // 重建友好餐馆筛选列表
  if (selectEl) {
    const curVal = selectEl.value || "all";
    selectEl.innerHTML = `<option value="all">全部试点街区</option>`;
    allDistricts.forEach((d) => {
      const opt = document.createElement("option");
      opt.value = d.id;
      opt.textContent = `${d.district} · ${d.name}`;
      selectEl.appendChild(opt);
    });
    selectEl.value = curVal;
  }
  allDistricts.forEach((d) => {
    const btn = document.createElement("button");
    btn.className = `district-chip${d.id === state.sandboxDistrictId ? " active" : ""}`;
    btn.textContent = d.is_custom
      ? `★ ${d.name} (${d.district.replace("市", "")})`
      : `${d.name} (${d.district.replace("区", "")})`;
    btn.addEventListener("click", () => {
      state.sandboxDistrictId = d.id;
      document.querySelectorAll(".district-chip").forEach((el) => el.classList.remove("active"));
      btn.classList.add("active");
      refreshSandbox();
      fetchLiveWeather(
        { adcode: d.adcode || "", city: d.district || "北京", address: d.name || "", lng: d.center?.[0], lat: d.center?.[1] },
        { reason: `切换街区实时天气(${d.name})` }
      );
    });
    wrap.appendChild(btn);
  });
}

function refreshSandbox() {
  const d = getDistrictById(state.sandboxDistrictId);
  if (!d) return;

  const v1 = d.v1_metrics || {};
  const pois = d.pois || {};
  const metricsGridHtml = d.is_custom
    ? `
      <div class="v1-cell"><small>评估范围</small><b>${v1.area_km2} km²</b></div>
      <div class="v1-cell"><small>实采驿站</small><b>${(pois.station || []).length} 处</b></div>
      <div class="v1-cell"><small>实采换电</small><b>${(pois.swap || []).length} 处</b></div>
      <div class="v1-cell"><small>实采公厕</small><b>${(pois.toilet || []).length} 处</b></div>
      <div class="v1-cell"><small>实采快餐</small><b>${(pois.food || []).length} 家</b></div>
      <div class="v1-cell"><small>快递网点</small><b>${(pois.courier || []).length} 处</b></div>
    `
    : `
      <div class="v1-cell"><small>辖区面积</small><b>${v1.area_km2} km²</b></div>
      <div class="v1-cell"><small>餐饮门店</small><b>${v1.catering_total} 家</b></div>
      <div class="v1-cell"><small>职住比</small><b>${v1.job_housing_ratio}</b></div>
      <div class="v1-cell"><small>写字楼密度</small><b>${v1.office_density_km2}/km²</b></div>
      <div class="v1-cell"><small>小区密度</small><b>${v1.residential_density_km2}/km²</b></div>
      <div class="v1-cell"><small>快餐占比</small><b>${v1.fast_food_ratio_pct}%</b></div>
    `;

  $("sandbox-v1-card").innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <strong style="font-size:13.5px;">${escapeHtml(d.district)} · ${escapeHtml(d.name)}</strong>
      <span class="tag tag-neutral">${escapeHtml(d.archetype)}</span>
    </div>
    <div class="v1-metric-grid">${metricsGridHtml}</div>
  `;

  const diagnosed = diagnoseStations(d, state.sandboxTimeSlot, state.sandboxVehicle);
  const mclp = solveMclpPlacement(d, {
    facilityType: state.sandboxFacilityType,
    count: state.sandboxNewCount,
    rideLimitMin: state.sandboxRideLimitMin,
    arterialAvoidWeight: state.sandboxArterialWeight / 100,
    timeSlot: state.sandboxTimeSlot,
    vehicleMode: state.sandboxVehicle,
  });

  const redCnt = diagnosed.filter((s) => s.status === "red").length;
  const co2Kg = mclp.greenMetrics.annualSavedCo2Kg;
  const savedKwh = mclp.greenMetrics.annualSavedKwh;
  const equivTrees = Math.max(0, Math.round(co2Kg / 18.3));
  const equivCharges = Math.max(0, Math.round(savedKwh / 1.2));
  $("sandbox-map-kpi").innerHTML = `
    <div class="map-kpi-card"><div class="map-kpi-label">没啥人去的驿站</div><div class="map-kpi-val" style="color:#b85c52;">${redCnt} / ${diagnosed.length}</div></div>
    <div class="map-kpi-card"><div class="map-kpi-label">现状 ${state.sandboxRideLimitMin} 分钟有效覆盖</div><div class="map-kpi-val">${mclp.beforePct}%</div></div>
    <div class="map-kpi-card"><div class="map-kpi-label">优化选址后覆盖率</div><div class="map-kpi-val" style="color:#547c5d;">${mclp.afterAiPct}% (+${(mclp.afterAiPct - mclp.beforePct).toFixed(1)}%)</div></div>
    <div class="map-kpi-card">
      <div class="map-kpi-label">预计年减碳 · 省电</div>
      <div class="map-kpi-val" style="color:#5b788a;">${co2Kg} kg CO₂</div>
      <div style="font-size:11px;color:#84796e;margin-top:2px;">年省<b>${savedKwh}</b>度电——相当于少充满电动车<b>${equivCharges}</b>次·多种<b>${equivTrees}</b>棵树</div>
    </div>
  `;

  renderSandboxChart(mclp);

  const stList = $("station-diagnosis-list");
  stList.innerHTML = "";
  diagnosed.slice(0, 7).forEach((st) => {
    const tagCls = st.status === "red" ? "tag-rose" : st.status === "amber" ? "tag-warm" : "tag-sage";
    const div = document.createElement("div");
    div.className = "station-item";
    div.innerHTML = `
      <div class="station-head">
        <span>${escapeHtml(st.name)}</span>
        <span class="tag ${tagCls}">${st.statusLabel} ${st.totalScore}分</span>
      </div>
      <div class="station-meta">${escapeHtml(st.road_tier)} · 距核心热区骑行 ${st.rideMin} 分钟 · ${escapeHtml(st.hours)}</div>
      <div class="station-advice ${st.status}">${escapeHtml(st.advice)}</div>
    `;
    div.addEventListener("click", () => {
      state.sandboxMap?.flyTo(st.lng, st.lat, 16);
      state.sandboxMap?.openInfo(
        st.lng,
        st.lat,
        `<strong>${escapeHtml(st.name)}</strong> [${escapeHtml(st.statusLabel)}]<br/>${escapeHtml(st.advice)}`
      );
    });
    stList.appendChild(div);
  });

  state.sandboxMap?.renderSandbox(d, diagnosed, mclp, state.sandboxLayers);
}

function renderSandboxChart(mclp) {
  if (!window.echarts) return;
  const dom = $("sandbox-mclp-chart");
  if (!state.sandboxChart) {
    state.sandboxChart = window.echarts.init(dom);
  }
  state.sandboxChart.setOption({
    grid: { top: 30, right: 16, bottom: 30, left: 42 },
    tooltip: { trigger: "axis", formatter: "{b}: {c}%" },
    xAxis: {
      type: "category",
      data: ["现状有效覆盖", "常规均分布点", "路网潮汐选址"],
      axisLabel: { fontSize: 11, color: "#5c5249" },
    },
    yAxis: { type: "value", max: 100, axisLabel: { formatter: "{value}%", fontSize: 11, color: "#84796e" } },
    series: [
      {
        type: "bar",
        barWidth: 32,
        data: [
          { value: mclp.beforePct, itemStyle: { color: "#cdc4b8", borderRadius: [5, 5, 0, 0] } },
          { value: mclp.afterBaselinePct, itemStyle: { color: "#d4a46a", borderRadius: [5, 5, 0, 0] } },
          { value: mclp.afterAiPct, itemStyle: { color: "#547c5d", borderRadius: [5, 5, 0, 0] } },
        ],
        label: { show: true, position: "top", formatter: "{c}%", fontWeight: "600", fontSize: 11.5, color: "#2c2520" },
      },
    ],
  });
}

// ======================================================
// 视图三：友好餐馆与五街区评估
// ======================================================
function renderOverviewDashboard() {
  const districts = state.dataset?.districts || [];
  if (!districts.length) return;

  $("overview-district-tbody").innerHTML = districts
    .map((d) => {
      const v1 = d.v1_metrics || {};
      const bc = d.baseline_comparison || {};
      const supplyCount = (d.pois?.swap?.length || 0) + (d.pois?.toilet?.length || 0) + (d.pois?.station?.length || 0);
      const supplyDensity = (supplyCount / Math.max(0.5, v1.area_km2)).toFixed(1);
      return `
        <tr>
          <td><b>${escapeHtml(d.district)}·${escapeHtml(d.name)}</b><br/><span style="font-size:11px;color:#6b7280;">${escapeHtml(d.archetype)}</span></td>
          <td>${v1.area_km2} km²</td>
          <td>${v1.catering_total} 家<br/><small style="color:#6b7280;">快餐 ${v1.fast_food_ratio_pct}%</small></td>
          <td><b>${supplyCount} 处</b><br/><small style="color:#486f8c;">密度 ${supplyDensity} 处/km²</small></td>
          <td>${bc.baseline_total_m || "-"} m / ${bc.baseline_total_min || "-"} min</td>
          <td><b style="color:#3b7660;">${bc.cluster_total_m || "-"} m / ${bc.cluster_total_min || "-"} min</b></td>
          <td><span class="tag tag-sage">少绕行 ${bc.saved_distance_pct || 0}% (-${bc.saved_distance_m || 0}m)</span></td>
        </tr>
      `;
    })
    .join("");

  if (window.echarts) {
    state.overviewCharts.forEach((c) => c.dispose());
    state.overviewCharts = [];

    const c1 = window.echarts.init($("chart-equity"));
    c1.setOption({
      tooltip: { trigger: "axis" },
      legend: { bottom: 4, itemGap: 18, textStyle: { fontSize: 12, color: "#5c5249" } },
      grid: { top: 44, left: 54, right: 54, bottom: 56 },
      xAxis: {
        type: "category",
        data: districts.map((d) => d.name),
        axisLabel: { fontSize: 11.5, color: "#5c5249", margin: 10 },
      },
      yAxis: [
        {
          type: "value",
          name: "设施密度(处/km²)",
          nameGap: 14,
          nameTextStyle: { fontSize: 11, color: "#84796e", align: "left" },
          axisLabel: { fontSize: 11, color: "#84796e" },
          splitLine: { lineStyle: { color: "#efe9e1" } },
        },
        {
          type: "value",
          name: "餐饮总数(家)",
          nameGap: 14,
          nameTextStyle: { fontSize: 11, color: "#84796e", align: "right" },
          axisLabel: { fontSize: 11, color: "#84796e" },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: "补给设施密度(处/km²)",
          type: "bar",
          barWidth: 24,
          itemStyle: { color: "#b5653d", borderRadius: [5, 5, 0, 0] },
          data: districts.map((d) =>
            Number(
              (
                ((d.pois?.swap?.length || 0) + (d.pois?.toilet?.length || 0) + (d.pois?.station?.length || 0)) /
                Math.max(0.5, d.v1_metrics.area_km2)
              ).toFixed(1)
            )
          ),
        },
        {
          name: "餐饮门店数(家)",
          type: "line",
          yAxisIndex: 1,
          smooth: true,
          itemStyle: { color: "#c48840" },
          lineStyle: { width: 2.5, color: "#c48840" },
          data: districts.map((d) => d.v1_metrics.catering_total),
        },
      ],
    });

    const c2 = window.echarts.init($("chart-baseline-all"));
    c2.setOption({
      tooltip: { trigger: "axis" },
      legend: { bottom: 4, itemGap: 18, textStyle: { fontSize: 12, color: "#5c5249" } },
      grid: { top: 44, left: 60, right: 20, bottom: 56 },
      xAxis: {
        type: "category",
        data: districts.map((d) => d.name),
        axisLabel: { fontSize: 11.5, color: "#5c5249", margin: 10 },
      },
      yAxis: {
        type: "value",
        name: "真实骑行距离(米)",
        nameGap: 14,
        nameTextStyle: { fontSize: 11, color: "#84796e", align: "left" },
        axisLabel: { fontSize: 11, color: "#84796e" },
        splitLine: { lineStyle: { color: "#efe9e1" } },
      },
      series: [
        {
          name: "分开跑三处(m)",
          type: "bar",
          barMaxWidth: 26,
          itemStyle: { color: "#cdc4b8", borderRadius: [4, 4, 0, 0] },
          data: districts.map((d) => d.baseline_comparison?.baseline_total_m || 0),
        },
        {
          name: "200m步行圈一站式(m)",
          type: "bar",
          barMaxWidth: 26,
          itemStyle: { color: "#547c5d", borderRadius: [4, 4, 0, 0] },
          data: districts.map((d) => d.baseline_comparison?.cluster_total_m || 0),
        },
      ],
    });
    state.overviewCharts.push(c1, c2);
  }

  renderCanteenTable();
}

async function runCustomCanteenAnalysis() {
  const addr = $("canteen-custom-addr").value.trim();
  const city = $("canteen-custom-city").value.trim() || "北京";
  const radiusM = Number($("canteen-custom-radius").value) || 1500;
  if (!addr) {
    $("canteen-custom-addr").focus();
    return;
  }

  const btn = $("canteen-custom-btn");
  btn.disabled = true;
  btn.textContent = "正在评估周边餐馆...";

  try {
    const resp = await fetch("/api/sandbox/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ city, address: addr, radius_m: radiusM }),
    });
    const data = await resp.json();
    if (data?.ok && data.district) {
      const dist = data.district;
      state.customDistricts[dist.id] = dist;
      state.canteenDistrictFilter = dist.id;
      if (data.trace_logs?.length) {
        state.traceLogger.appendLive(data.trace_logs, `友好餐馆实时评估(${dist.name})`);
      }
      if (data.weather) {
        state.weatherTarget = { adcode: dist.adcode || data.weather.adcode || "", city: dist.district, address: dist.name, lng: dist.center?.[0], lat: dist.center?.[1] };
        if (data.weather.source === "amap_live") {
          state.weatherLastFetchedAt = Date.now();
          updateWeatherBar(data.weather, false);
        } else {
          fetchLiveWeather(state.weatherTarget, { reason: "补拉餐馆评估区实时天气" });
        }
      }
      renderDistrictChips();
      $("canteen-filter-select").value = dist.id;
      renderCanteenTable();
    } else {
      alert(data?.error || "未能识别该地点，请换个更明确的城市或商圈名试试。");
    }
  } catch (err) {
    console.warn("Custom canteen analysis failed:", err);
    alert("实时评估遇到网络波动，请稍后再试。");
  } finally {
    btn.disabled = false;
    btn.textContent = "实时评估该区域餐馆";
  }
}

function renderCanteenTable() {
  const districts = [
    ...(state.dataset?.districts || []),
    ...Object.values(state.customDistricts || {}),
  ];
  const filtered =
    state.canteenDistrictFilter === "all"
      ? districts
      : districts.filter((d) => d.id === state.canteenDistrictFilter);

  const perDistrictLimit = state.canteenDistrictFilter === "all" ? 6 : 15;
  const allCanteens = filtered
    .flatMap((d) => matchFriendlyCanteens(d).slice(0, perDistrictLimit))
    .sort((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, 18);

  $("canteen-tbody").innerHTML = allCanteens.length
    ? allCanteens
        .map(
          (c, i) => `
      <tr>
        <td><b>#${i + 1}</b></td>
        <td>
          <b>${escapeHtml(c.name)}</b>${c.avg_cost ? ` <span style="color:#84796e;font-size:11px;">(人均约 ¥${c.avg_cost})</span>` : ""}
          <br/><small style="color:#84796e;">${escapeHtml(c.address)}</small>
          ${c.rider_offer ? `<br/><span class="food-offer-badge">${escapeHtml(c.rider_offer)}</span>` : ""}
        </td>
        <td>${escapeHtml(c.districtArea)}·${escapeHtml(c.districtName)}</td>
        <td>${c.isBlindSpot ? `<span class="tag tag-rose">驿站盲区 (${c.nearestStationM}m)</span>` : `<span class="tag tag-neutral">近驿站 (${c.nearestStationM}m)</span>`}</td>
        <td>${escapeHtml(c.suggestedSlot)}</td>
        <td>日均 +${c.estDailyOrders} 单 / <b style="color:#547c5d;">约 ¥${c.estMonthlyRevenue.toLocaleString()}/月</b></td>
        <td><span class="tag tag-sage">${c.priorityScore} 分</span></td>
      </tr>
    `
        )
        .join("")
    : `<tr><td colspan="7" style="text-align:center;color:#84796e;padding:24px;">该区域范围内暂未检索到匹配的实惠快餐，建议扩大评估半径再试。</td></tr>`;
}

function renderTraceDrawer() {
  const logs = state.traceLogger.logs;
  const countEl = $("trace-count-inline");
  if (countEl) countEl.textContent = String(logs.length);
  $("trace-summary").textContent = `已记录 ${logs.length} 次高德接口调用（成功 ${logs.filter((x) => x.ok).length} 次，密钥均已脱敏）。`;
  $("trace-list").innerHTML = logs
    .slice(0, 80)
    .map(
      (l) => `
      <div class="trace-entry ${l.ok ? "ok" : "err"}">
        <div style="display:flex;justify-content:space-between;gap:8px;font-weight:600;">
          <span>[${escapeHtml(l.phase || l.tool)}] ${escapeHtml(l.endpoint)}</span>
          <span style="color:${l.ok ? "#3b7660" : "#b05656"};">${l.ok ? "OK" : "ERR"} · ${l.latency_ms}ms · ${l.returned_items}项</span>
        </div>
        <div style="color:#4b5563;margin-top:2px;">${escapeHtml(l.note || "")}</div>
        <div style="color:#6b7280;margin-top:2px;word-break:break-all;">params: ${escapeHtml(JSON.stringify(l.params || {}))}</div>
      </div>
    `
    )
    .join("");
}

bootstrap();
