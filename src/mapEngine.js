// 高德地图 JS API 2.0 空间可视化引擎封装（低饱和度城市导视配色 + 200m 步行补给圈）
import { escapeHtml } from "./traceLogger.js";

let amapLoadPromise = null;

export function loadAmapJsApi(jsApiKey, securityJsCode, traceLogger) {
  if (window.AMap) return Promise.resolve(window.AMap);
  if (amapLoadPromise) return amapLoadPromise;

  amapLoadPromise = new Promise((resolve, reject) => {
    if (!jsApiKey) {
      reject(new Error("未获取到 AMAP_JS_API_KEY"));
      return;
    }
    window._AMapSecurityConfig = { securityJsCode: securityJsCode || "" };
    const t0 = performance.now();
    const script = document.createElement("script");
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(jsApiKey)}&plugin=AMap.Scale`;
    script.async = true;
    script.onload = () => {
      traceLogger?.addClientEvent(
        "JS API 2.0 /maps",
        "初始化高德地图 JS API 2.0 引擎",
        { version: "2.0", key: `${jsApiKey.slice(0, 4)}****${jsApiKey.slice(-4)}` },
        true,
        1,
        Math.round(performance.now() - t0)
      );
      resolve(window.AMap);
    };
    script.onerror = () => reject(new Error("高德 JS API 加载失败，请检查网络"));
    document.head.appendChild(script);
  });
  return amapLoadPromise;
}

function makePinContent(bgColor, glyph, label = "", pulse = false) {
  const pulseHtml = pulse
    ? `<span style="position:absolute;inset:-5px;border-radius:50%;border:2px solid ${bgColor};opacity:0.42;"></span>`
    : "";
  const labelHtml = label
    ? `<div style="position:absolute;top:-24px;left:50%;transform:translateX(-50%);white-space:nowrap;background:rgba(31,41,55,0.88);color:#fff;font-size:11px;font-weight:500;padding:2px 7px;border-radius:5px;box-shadow:0 2px 6px rgba(0,0,0,0.16);">${escapeHtml(label)}</div>`
    : "";
  return `
    <div style="position:relative;width:27px;height:27px;border-radius:50%;background:${bgColor};color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;border:2px solid #fff;box-shadow:0 2px 8px rgba(31,41,55,0.22);cursor:pointer;">
      ${pulseHtml}${labelHtml}${glyph}
    </div>`;
}

export class RiderMapEngine {
  constructor(containerId, traceLogger) {
    this.containerId = containerId;
    this.traceLogger = traceLogger;
    this.map = null;
    this.overlays = [];
    this.infoWindow = null;
  }

  async init(center = [116.4535, 39.9082], zoom = 14) {
    if (this.map) return this.map;
    if (!window.AMap) return null;
    const el = document.getElementById(this.containerId);
    if (el && el.clientHeight < 100) {
      el.style.height = "480px";
    }
    this.map = new window.AMap.Map(this.containerId, {
      viewMode: "2D",
      zoom,
      center,
      mapStyle: "amap://styles/whitesmoke",
      resizeEnable: true,
    });
    try {
      this.map.addControl(new window.AMap.Scale());
    } catch (_) {}
    this.infoWindow = new window.AMap.InfoWindow({ offset: new window.AMap.Pixel(0, -18) });
    return this.map;
  }

  clear() {
    if (!this.map) return;
    if (this.overlays.length) {
      this.map.remove(this.overlays);
      this.overlays = [];
    }
    this.infoWindow?.close();
  }

  flyTo(lng, lat, zoom = 15) {
    if (!this.map) return;
    this.map.setZoomAndCenter(zoom, [lng, lat], false, 420);
  }

  safeFitView(fallbackCenter, fallbackZoom = 15) {
    if (!this.map) return;
    const el = document.getElementById(this.containerId);
    if (!el || el.clientWidth < 50 || el.clientHeight < 50) {
      this.flyTo(fallbackCenter[0], fallbackCenter[1], fallbackZoom);
      return;
    }
    try {
      this.map.resize();
      if (this.overlays.length) {
        this.map.setFitView(this.overlays, false, [60, 60, 60, 60], 16);
      } else {
        this.flyTo(fallbackCenter[0], fallbackCenter[1], fallbackZoom);
      }
    } catch (_) {
      this.flyTo(fallbackCenter[0], fallbackCenter[1], fallbackZoom);
    }
  }

  openInfo(lng, lat, html) {
    if (!this.map || !this.infoWindow) return;
    this.infoWindow.setContent(`<div style="font-size:12.5px;line-height:1.55;max-width:265px;color:#1f2937;">${html}</div>`);
    this.infoWindow.open(this.map, [lng, lat]);
  }

  addOverlay(ov) {
    if (!this.map || !ov) return;
    this.map.add(ov);
    this.overlays.push(ov);
  }

  /**
   * 渲染【顺路补给】200m 步行圈与高德骑行路线
   */
  renderRiderPlan(planResult, selectedIdx = 0) {
    if (!this.map || !planResult) return;
    this.clear();

    const origin = planResult.origin;
    const destination = planResult.destination;
    const clusters = planResult.clusters || [];
    const active = clusters[selectedIdx] || clusters[0];

    const originMarker = new window.AMap.Marker({
      position: [origin.lng, origin.lat],
      content: makePinContent("#374151", "起", origin.name, true),
      offset: new window.AMap.Pixel(-13, -13),
      zIndex: 140,
    });
    this.addOverlay(originMarker);

    if (destination && destination.lng && destination.lat) {
      const destMarker = new window.AMap.Marker({
        position: [destination.lng, destination.lat],
        content: makePinContent("#5b788a", "终", `下一站：${destination.name}`, true),
        offset: new window.AMap.Pixel(-13, -13),
        zIndex: 140,
      });
      this.addOverlay(destMarker);
    }

    if (!active) {
      this.flyTo(origin.lng, origin.lat, 14);
      return;
    }

    // 200m 步行补给圈（暖橄榄绿）
    const walkCircle = new window.AMap.Circle({
      center: [active.anchor.lng, active.anchor.lat],
      radius: 200,
      strokeColor: "#547c5d",
      strokeWeight: 2,
      strokeStyle: "dashed",
      fillColor: "#547c5d",
      fillOpacity: 0.12,
      zIndex: 40,
    });
    this.addOverlay(walkCircle);

    // 第一段：起点 A -> 补给点 C（低饱和暖陶棕）
    const polyPath =
      active.route?.polyline?.length >= 2
        ? active.route.polyline
        : [[origin.lng, origin.lat], [active.anchor.lng, active.anchor.lat]];
    const routeLine = new window.AMap.Polyline({
      path: polyPath,
      strokeColor: "#b5653d",
      strokeWeight: 5,
      strokeOpacity: 0.88,
      lineJoin: "round",
      showDir: true,
      zIndex: 110,
    });
    this.addOverlay(routeLine);

    // 第二段（若有下一站 B）：补给点 C -> 下一站 B（低饱和石板蓝）
    if (destination && active.route_to_dest) {
      const polyPath2 =
        active.route_to_dest.polyline?.length >= 2
          ? active.route_to_dest.polyline
          : [[active.anchor.lng, active.anchor.lat], [destination.lng, destination.lat]];
      const routeLine2 = new window.AMap.Polyline({
        path: polyPath2,
        strokeColor: "#5b788a",
        strokeWeight: 5,
        strokeOpacity: 0.86,
        lineJoin: "round",
        showDir: true,
        zIndex: 108,
      });
      this.addOverlay(routeLine2);
    }

    const catMeta = {
      swap: { color: "#c48840", glyph: "电", label: "换电/充电" },
      toilet: { color: "#5b788a", glyph: "厕", label: "公共厕所" },
      food: { color: "#b5653d", glyph: "餐", label: "实惠快餐" },
      station: { color: "#547c5d", glyph: "驿", label: "歇脚驿站" },
    };

    const drawnIds = new Set();

    const drawPoi = (cat, poi, isAnchor = false) => {
      if (!poi || drawnIds.has(poi.id)) return;
      drawnIds.add(poi.id);
      const m = catMeta[cat] || { color: "#64748b", glyph: "点", label: cat };
      const marker = new window.AMap.Marker({
        position: [poi.lng, poi.lat],
        content: makePinContent(m.color, m.glyph, isAnchor ? m.label : "", isAnchor),
        offset: new window.AMap.Pixel(-13, -13),
        zIndex: isAnchor ? 135 : 118,
      });
      marker.on("click", () => {
        const navUrl = `https://uri.amap.com/navigation?to=${poi.lng},${poi.lat},${encodeURIComponent(poi.name)}&mode=ride&coordinate=gaode`;
        const costLine = poi.avg_cost ? `参考人均：约 ¥${poi.avg_cost}<br/>` : "";
        const offerLine = poi.rider_offer ? `<div style="margin:4px 0;padding:3px 6px;background:#faf4ec;color:#9a6529;border-radius:4px;font-size:11.5px;">${escapeHtml(poi.rider_offer)}</div>` : "";
        this.openInfo(
          poi.lng,
          poi.lat,
          `<strong>${escapeHtml(poi.name)}</strong><br/>
           ${escapeHtml(m.label)} · ${escapeHtml(poi.road_tier || "")}<br/>
           地址：${escapeHtml(poi.address)}<br/>
           ${costLine}${offerLine}
           ${poi.walk_from_anchor_m != null ? `距停靠点步行约 <b>${poi.walk_from_anchor_m} 米</b><br/>` : "主停靠点<br/>"}
           <a class="nav-link-btn" target="_blank" rel="noopener" href="${navUrl}">高德导航去这里 ↗</a>`
        );
      });
      this.addOverlay(marker);
    };

    // 绘制核心补给成员
    Object.entries(active.members || {}).forEach(([cat, poi]) => {
      if (cat === "food") return; // 快餐统一画 3 家
      drawPoi(cat, poi, poi.id === active.anchor.id);
    });

    // 绘制至少 3 家周边实惠快餐
    const foodList = active.foods?.length ? active.foods.slice(0, 3) : active.members?.food ? [active.members.food] : [];
    foodList.forEach((f) => drawPoi("food", f, f.id === active.anchor.id));

    // 其他备选补给点
    clusters.forEach((c, idx) => {
      if (idx === selectedIdx) return;
      const m = new window.AMap.Marker({
        position: [c.anchor.lng, c.anchor.lat],
        content: makePinContent("#9ca3af", String(idx + 1), `备选 ${idx + 1}`),
        offset: new window.AMap.Pixel(-13, -13),
        zIndex: 90,
      });
      this.addOverlay(m);
    });

    this.safeFitView([active.anchor.lng, active.anchor.lat], 15);
    this.traceLogger?.addClientEvent(
      "JS API 2.0 /renderRiderPlan",
      `渲染 200m 步行补给圈与高德骑行路线（${active.anchor.name}）`,
      { origin: origin.name, route_m: active.route?.ride_distance_m },
      true,
      this.overlays.length,
      14
    );
  }

  /**
   * 渲染【街区规划沙盘】热力、存量驿站体检与 MCLP 新增选址
   */
  renderSandbox(district, diagnosedStations, mclpResult, layers = {}) {
    if (!this.map || !district) return;
    this.clear();

    if (layers.heatmap !== false && mclpResult?.grid) {
      const maxR = Math.max(1, ...mclpResult.grid.map((g) => g.estimatedRiders));
      mclpResult.grid.forEach((g) => {
        const ratio = g.estimatedRiders / maxR;
        const fillColor = ratio > 0.72 ? "#c27a6e" : ratio > 0.45 ? "#d4a66a" : "#7fa5bd";
        const circle = new window.AMap.Circle({
          center: [g.lng, g.lat],
          radius: district.id === "beiqijia" ? 250 + ratio * 220 : 115 + ratio * 120,
          strokeWeight: 0,
          fillColor,
          fillOpacity: 0.16 + ratio * 0.18,
          zIndex: 20,
        });
        this.addOverlay(circle);
      });
    }

    if (layers.baselineRing && diagnosedStations.length) {
      const targetSt = diagnosedStations[0];
      const fakeCircle = new window.AMap.Circle({
        center: [targetSt.lng, targetSt.lat],
        radius: 650,
        strokeColor: "#9ca3af",
        strokeWeight: 1.8,
        strokeStyle: "dashed",
        fillColor: "#cbd5e1",
        fillOpacity: 0.09,
        zIndex: 25,
      });
      const realRadius = Math.round(650 / (targetSt.detour || 1.35));
      const realCircle = new window.AMap.Circle({
        center: [targetSt.lng, targetSt.lat],
        radius: realRadius,
        strokeColor: "#486f8c",
        strokeWeight: 2,
        fillColor: "#486f8c",
        fillOpacity: 0.12,
        zIndex: 28,
      });
      this.addOverlay(fakeCircle);
      this.addOverlay(realCircle);
    }

    const addSmallDots = (list, color, label) => {
      (list || []).forEach((p) => {
        const cm = new window.AMap.CircleMarker({
          center: [p.lng, p.lat],
          radius: 4.5,
          strokeColor: "#fff",
          strokeWeight: 1.5,
          fillColor: color,
          fillOpacity: 0.85,
          zIndex: 55,
          cursor: "pointer",
        });
        cm.on("click", () => {
          this.openInfo(
            p.lng,
            p.lat,
            `<strong>${escapeHtml(p.name)}</strong><br/>${escapeHtml(label)} · ${escapeHtml(p.road_tier)}<br/>地址：${escapeHtml(p.address)}`
          );
        });
        this.addOverlay(cm);
      });
    };

    if (layers.swap) addSmallDots(district.pois?.swap, "#b57c3c", "换电/充电点");
    if (layers.toilet) addSmallDots(district.pois?.toilet, "#486f8c", "公共厕所");
    if (layers.courier) addSmallDots(district.pois?.courier, "#6d7696", "末端快递网点");

    if (layers.stations !== false) {
      const colorMap = { red: "#b05656", amber: "#b5843f", green: "#3b7660" };
      diagnosedStations.forEach((st) => {
        const col = colorMap[st.status] || "#6b7280";
        const marker = new window.AMap.Marker({
          position: [st.lng, st.lat],
          content: makePinContent(col, "驿"),
          offset: new window.AMap.Pixel(-13, -13),
          zIndex: 100,
        });
        marker.on("click", () => {
          this.openInfo(
            st.lng,
            st.lat,
            `<strong>${escapeHtml(st.name)}</strong> <span style="color:${col};font-weight:600;">[${escapeHtml(st.statusLabel)} · ${st.totalScore}分]</span><br/>
             道路条件：${escapeHtml(st.road_tier)} | 开放：${escapeHtml(st.hours)}<br/>
             距核心热区骑行：<b>${st.rideMin} 分钟</b><br/>
             <div style="margin-top:5px;padding:6px;background:#f9fafb;border-radius:6px;"><b>优化建议：</b>${escapeHtml(st.advice)}</div>`
          );
        });
        this.addOverlay(marker);
      });
    }

    if (layers.mclp !== false && mclpResult?.selectedSites) {
      mclpResult.selectedSites.forEach((site) => {
        const halo = new window.AMap.Circle({
          center: [site.lng, site.lat],
          radius: Math.min(820, site.coverRadiusM),
          strokeColor: "#547c5d",
          strokeWeight: 1.8,
          strokeStyle: "dashed",
          fillColor: "#547c5d",
          fillOpacity: 0.11,
          zIndex: 60,
        });
        const pin = new window.AMap.Marker({
          position: [site.lng, site.lat],
          content: makePinContent("#b5653d", `+${site.rank}`, `建议#${site.rank} (+${site.addedRiders}人)`, true),
          offset: new window.AMap.Pixel(-13, -13),
          zIndex: 130,
        });
        pin.on("click", () => {
          this.openInfo(
            site.lng,
            site.lat,
            `<strong>${escapeHtml(site.facilityLabel)} #${site.rank}</strong><br/>
             毗邻参照：${escapeHtml(site.nearAnchor)}<br/>
             路侧条件：${escapeHtml(site.roadTier)}（停靠适宜度 ${(site.suitability * 100).toFixed(0)}%）<br/>
             预计新增日均服务：<b>+${site.addedRiders} 人次/日</b>`
          );
        });
        this.addOverlay(halo);
        this.addOverlay(pin);
      });
    }

    const zoom = district.id === "beiqijia" ? 13 : 14.5;
    this.flyTo(district.center[0], district.center[1], zoom);
  }
}
