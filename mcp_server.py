#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
暖途智驿 (RiderHaven AI) - 高德空间智能 MCP Server (JSON-RPC 2.0 STDIO / HTTP)
封装高德开放平台 Web 服务 API 与空间微聚落求解算法，供大模型 Agent 与 Web 网关统一调用。
"""

import http.client
import json
import math
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
ENV_PATH = os.path.join(ROOT_DIR, ".env")
CONFIG_PATH = os.path.join(ROOT_DIR, "config", "city_config.json")

# 线程本地 HTTPS 长连接池 + 内存 TTL 缓存 + 3 QPS 滑动窗口限速器（贴合高德个人 Key 配额，零依赖）
_TLS_LOCAL = threading.local()
_CACHE_LOCK = threading.Lock()
_AMAP_CACHE = {}  # cache_key -> (expire_ts, payload, ok, status_code, count, err)
_QPS_LOCK = threading.Lock()
_QPS_STAMPS = []


def _pace_amap_qps(max_qps=3, window_s=1.06):
    """控制实际发往高德 API 的请求不超过 3 QPS，避免触发 CUQPS 限流导致数据漏采。"""
    while True:
        with _QPS_LOCK:
            now = time.monotonic()
            while _QPS_STAMPS and now - _QPS_STAMPS[0] >= window_s:
                _QPS_STAMPS.pop(0)
            if len(_QPS_STAMPS) < max_qps:
                _QPS_STAMPS.append(now)
                return
            wait_s = window_s - (now - _QPS_STAMPS[0]) + 0.02
        if wait_s > 0:
            time.sleep(min(wait_s, 0.5))


def _get_https_conn():
    conn = getattr(_TLS_LOCAL, "conn", None)
    if conn is None:
        conn = http.client.HTTPSConnection("restapi.amap.com", timeout=5)
        _TLS_LOCAL.conn = conn
    return conn


def _reset_https_conn():
    conn = getattr(_TLS_LOCAL, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
    _TLS_LOCAL.conn = None


def load_env():
    env = dict(os.environ)
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env.setdefault(k.strip(), v.strip())
    return env


def mask_key(key):
    if not key or len(key) < 8:
        return "****"
    return f"{key[:4]}****{key[-4:]}"


def haversine_m(lng1, lat1, lng2, lat2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def amap_get(endpoint, params, api_key, traces, note=""):
    if not api_key:
        traces.append(
            {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "tool": "amap_rest",
                "endpoint": endpoint,
                "note": note,
                "params": params,
                "http_status": 0,
                "ok": False,
                "returned_items": 0,
                "latency_ms": 0,
                "error": "AMAP_WEB_SERVICE_KEY 未配置",
            }
        )
        return {}, False

    safe_params = dict(params)
    safe_params["key"] = mask_key(api_key)
    cache_key = (endpoint, tuple(sorted((str(k), str(v)) for k, v in params.items())))
    now_ts = time.time()

    with _CACHE_LOCK:
        cached = _AMAP_CACHE.get(cache_key)
        if cached and cached[0] > now_ts:
            _, data, ok, status_code, count, err = cached
            traces.append(
                {
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "tool": "amap_mcp_bridge(cache)",
                    "endpoint": endpoint,
                    "note": f"{note}（缓存命中）",
                    "params": safe_params,
                    "http_status": status_code,
                    "ok": ok,
                    "returned_items": count,
                    "latency_ms": 0.4,
                    "error": err,
                }
            )
            return data, ok

    full_params = dict(params)
    full_params["key"] = api_key
    qs = urllib.parse.urlencode(full_params, safe="|,")
    req_path = f"{endpoint}?{qs}"

    t0 = time.perf_counter()
    status_code = 0
    ok = False
    count = 0
    err = ""
    data = {}

    for attempt in range(3):
        try:
            _pace_amap_qps()
            conn = _get_https_conn()
            conn.request(
                "GET",
                req_path,
                headers={
                    "User-Agent": "RiderHavenAI-MCP/1.0",
                    "Connection": "keep-alive",
                },
            )
            resp = conn.getresponse()
            status_code = resp.status
            raw = resp.read().decode("utf-8")
            data = json.loads(raw)
            if endpoint.startswith("/v4/"):
                ok = data.get("errcode") == 0
                count = len(data.get("data", {}).get("paths", [])) if ok else 0
                if not ok:
                    err = str(data.get("errmsg") or data.get("errdetail") or "")
            else:
                ok = data.get("status") == "1"
                for k in ("pois", "lives", "geocodes", "regeocode"):
                    if k in data:
                        val = data[k]
                        count = len(val) if isinstance(val, list) else (1 if val else 0)
                        break
                if not ok:
                    err = str(data.get("info") or "")
            if not ok and ("CUQPS" in err or "QPS" in err) and attempt < 2:
                time.sleep(0.45 * (attempt + 1))
                continue
            break
        except Exception as exc:
            _reset_https_conn()
            err = str(exc)
            if attempt == 0:
                continue

    elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
    if ok:
        ttl = 300 if "weather" in endpoint else 600  # 天气缓存缩短至 5 分钟，保障实况及时更新
        with _CACHE_LOCK:
            if len(_AMAP_CACHE) > 400:
                _AMAP_CACHE.clear()
            _AMAP_CACHE[cache_key] = (now_ts + ttl, data, ok, status_code, count, err)

    traces.append(
        {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "tool": "amap_mcp_bridge",
            "endpoint": endpoint,
            "note": note,
            "params": safe_params,
            "http_status": status_code,
            "ok": ok,
            "returned_items": count,
            "latency_ms": elapsed_ms,
            "error": err,
        }
    )
    return data, ok


def classify_road_parking(address, name):
    text = f"{address or ''} {name or ''}"
    arterial_kw = ["大街", "三环", "四环", "二环", "五环", "高速", "立交", "主路", "大道", "快速路", "高架"]
    hutong_kw = ["胡同", "窄巷", "弄堂"]
    side_kw = ["支路", "西路", "东街", "南街", "北街", "社区", "小区", "号院", "里", "巷", "园区", "广场"]
    if any(k in text for k in arterial_kw) and not any(k in text for k in side_kw):
        return "主干道严管段", 0.36, 0.22
    if any(k in text for k in hutong_kw):
        return "老城胡同微巷", 0.78, 0.42
    return "小路/社区周边", 0.86, 0.80


# 高德按关键词模糊匹配，搜“换电柜”会带出写字楼、充电宝和汽车换电站，搜“驿站”会带出卫生院和停车场，需按名称再筛一遍
SWAP_KEEP_KW = ["换电", "电动车", "电动自行车", "充电棚", "爱玛", "雅迪", "小牛", "九号"]
SWAP_BAD_KW = ["汽车充电", "汽车换电", "巧克力换电", "北汽", "蓝谷", "奥动", "易易换电", "特斯拉", "蔚来", "小鹏", "理想超充", "极氪", "超级充电", "开迈斯", "特来电", "星星充电", "国家电网充电", "中石化", "中国石化"]
STATION_BAD_KW = ["卫生服务", "卫生院", "卫生站", "医院", "诊所", "门诊", "药房", "康养", "停车场", "生鲜", "物业公司", "菜鸟", "快鸟", "快递", "派出所", "司法所", "警务站", "消防", "计生", "家政", "维修", "洗车", "ATM", "自助银行"]


def is_two_wheel_swap(name):
    return any(k in name for k in SWAP_KEEP_KW) and not any(k in name for k in SWAP_BAD_KW)


def is_rest_stop(name):
    return not any(k in name for k in STATION_BAD_KW)


def normalize_spoken_query(query):
    """纠正中文语音识别在骑手高频词上的常见同音误识别。"""
    q = (query or "").strip()
    replacements = [
        ("换个店", "换个电"),
        ("充个店", "充个电"),
        ("换垫", "换电"),
        ("喝热睡", "喝热水"),
    ]
    for src, dst in replacements:
        q = q.replace(src, dst)
    return q


def parse_natural_query(query, default_city="北京"):
    q = normalize_spoken_query(query)
    vehicle = "tricycle" if any(k in q for k in ["三轮", "快递", "派件", "分拣", "装卸"]) else "ebike"
    time_slot = "offpeak"
    if any(k in q for k in ["晚高峰", "下班高峰", "17点", "18点", "19点", "5点半", "6点"]):
        time_slot = "evening_rush"
    elif any(k in q for k in ["夜", "晚", "凌晨", "宵夜", "夜宵", "22点", "23点", "21点"]):
        time_slot = "night"
    elif any(k in q for k in ["早", "上午", "8点", "9点"]):
        time_slot = "morning"
    elif any(k in q for k in ["午高峰", "12点", "中午"]):
        time_slot = "lunch"

    weather_alert = any(k in q for k in ["暴雨", "下雨", "雨雪", "大雪", "寒潮", "严寒", "天冷", "好冷", "太冷", "高温", "酷暑", "避雨", "避寒", "避暑"])

    needs = []
    if any(k in q for k in ["换电", "换个电", "充电", "充个电", "电量", "没电", "电池", "续航"]):
        needs.append("swap")
    if any(k in q for k in ["厕", "卫生间", "洗手间", "内急"]):
        needs.append("toilet")
    if any(k in q for k in ["饭", "餐", "吃", "面", "快餐", "饿", "食堂", "便宜", "15元", "20元"]):
        needs.append("food")
    if any(k in q for k in ["驿站", "歇脚", "休息", "热水", "喝水", "避雨", "避寒", "停", "装卸"]):
        needs.append("station")

    if not needs:
        needs = ["station", "toilet", "food"] if vehicle == "tricycle" else ["swap", "toilet", "food"]

    # 严格提取自然语言中的起点与“下一站目的地”（目的地必须含明确趋向词，防止将口语“然后/找个地儿”误判为地点）
    address_guess = ""
    dest_guess = ""

    dest_patterns = [
        r"(?:(?:休整后|修正后|休息后|换电后|吃完后|之后|然后|接着|待会儿|待会|一会儿|顺路|还要|准备|打算)[\s，,、]*)?(?:我要去|要去|下一站去|下一站是|下一站到|前往|去|到)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|送东西|送文件|快递|外卖|办事|跑单|接单|附近|周边|一带|那边|那里|想|顺路|还要|我要|帮我|然后|找|换|吃|喝|歇|休|上|,|，|。|\s|$)",
    ]
    stop_dest = [
        "地方", "地儿", "哪儿", "哪里", "休整", "休息", "换电", "换个", "充电",
        "吃饭", "吃顿", "喝水", "热水", "歇脚", "厕所", "卫生间", "顺路",
        "附近", "周边", "现在", "天冷", "很冷", "有点", "想", "找", "买", "办",
    ]
    for pat in dest_patterns:
        m = re.search(pat, q)
        if m:
            cand = re.sub(r"(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|快递|外卖|跑单|附近|周边)+$", "", m.group(1).strip())
            if cand and not any(sw in cand for sw in stop_dest) and len(cand) >= 2:
                dest_guess = cand
                break

    origin_patterns = [
        r"(?:我现在在|目前在|现在在|我在|刚在|定位到|从|在)\s*([\u4e00-\u9fa5A-Za-z0-9·\-]{2,14}?)(?:然后|现在|今天|刚才|这边|这里|待会儿|待会|一会儿|之后|顺路|要去|去|到|前往|准备|打算|因为|有点|太冷|好冷|天冷|下雨|下雪|我要|我想|想找|送快递|送外卖|取快递|派件|送餐|送单|送完|跑完|跑单|附近|周边|一带|刚|找|想|开|剩|有|的|,|，|。|\s|$)",
    ]
    for pat in origin_patterns:
        m = re.search(pat, q)
        if m:
            cand = m.group(1).strip()
            stop_words = ["快递三轮车", "外卖", "骑手", "午高峰", "晚高峰", "附近", "周边", "这里", "北京", "上海", "杭州"]
            if cand and cand not in stop_words and cand != dest_guess and len(cand) >= 2:
                address_guess = cand
                break

    city_guess = default_city
    for c in ["北京", "上海", "杭州", "深圳", "广州", "成都", "南京", "武汉", "西安", "苏州", "天津", "重庆"]:
        if c in q:
            city_guess = c
            break

    return {
        "raw_query": q,
        "vehicle_mode": vehicle,
        "time_slot": time_slot,
        "weather_alert": weather_alert,
        "needs": needs,
        "address_guess": address_guess,
        "dest_guess": dest_guess,
        "city_guess": city_guess,
    }


def tool_regeo(lng, lat, api_key, traces):
    rev, ok = amap_get(
        "/v3/geocode/regeo",
        {"location": f"{float(lng):.6f},{float(lat):.6f}", "extensions": "base"},
        api_key,
        traces,
        note="逆地理编码解析当前位置",
    )
    if ok:
        rg = rev.get("regeocode") or {}
        comp = rg.get("addressComponent") or {}
        city = comp.get("city")
        if not city or isinstance(city, list):
            city = comp.get("province") or "北京市"
        district = comp.get("district") or ""
        township = comp.get("township") or ""
        street_num = comp.get("streetNumber") or {}
        street = street_num.get("street") or ""
        short_addr = f"{district}{street or township}".strip() or rg.get("formatted_address", "当前位置")
        return {
            "ok": True,
            "lng": round(float(lng), 6),
            "lat": round(float(lat), 6),
            "city": str(city).replace("市", ""),
            "adcode": str(comp.get("adcode") or "110000"),
            "address": short_addr,
            "formatted_address": str(rg.get("formatted_address") or short_addr),
        }
    return {"ok": False, "error": "逆地理编码失败"}


def tool_ip_locate(api_key, traces):
    res, ok = amap_get("/v3/ip", {}, api_key, traces, note="高德IP定位兜底获取当前城市")
    if ok and res.get("city") and not isinstance(res.get("city"), list):
        rect = str(res.get("rectangle") or "")
        lng, lat = 116.397428, 39.90923
        if ";" in rect:
            p1, p2 = rect.split(";", 1)
            x1, y1 = [float(v) for v in p1.split(",")]
            x2, y2 = [float(v) for v in p2.split(",")]
            lng, lat = round((x1 + x2) / 2, 6), round((y1 + y2) / 2, 6)
        return {
            "ok": True,
            "city": str(res.get("city")).replace("市", ""),
            "adcode": str(res.get("adcode") or "110000"),
            "address": str(res.get("city")),
            "lng": lng,
            "lat": lat,
        }
    return {"ok": False, "error": "IP定位不可用"}


def tool_geocode(address, city, api_key, traces):
    # 自动剥离地址末尾误带的动作后缀（如“北京理工大学送快递” -> “北京理工大学”）
    cleaned = re.sub(r"(?:送快递|送外卖|取快递|拿快递|派件|送餐|送单|取餐|送货|跑单)+$", "", str(address or "").strip()).strip()
    address = cleaned or str(address or "").strip()
    # 先尝试 POI 文本搜索（对“望京SOHO”、“杭州未来科技城”、“北新桥簋街”等口语地标更精准；extensions=all 才能返回 adcode）
    poi_res, ok = amap_get(
        "/v3/place/text",
        {"keywords": address, "city": city or "", "offset": "3", "page": "1", "extensions": "all"},
        api_key,
        traces,
        note=f"高德地标检索:{city}{address}",
    )
    if ok and poi_res.get("pois"):
        p = poi_res["pois"][0]
        loc = p.get("location", "")
        if "," in loc:
            lng, lat = [float(x) for x in loc.split(",", 1)]
            return {
                "name": p.get("name", address),
                "formatted_address": f"{p.get('cityname', '')}{p.get('adname', '')}{p.get('address', '')}",
                "adcode": str(p.get("adcode") or ""),
                "city": str(p.get("cityname") or city or ""),
                "lng": round(lng, 6),
                "lat": round(lat, 6),
                "source": "amap_place_text",
            }

    geo_res, ok2 = amap_get(
        "/v3/geocode/geo",
        {"address": address, "city": city or ""},
        api_key,
        traces,
        note=f"高德地理编码:{city}{address}",
    )
    if ok2 and geo_res.get("geocodes"):
        g = geo_res["geocodes"][0]
        loc = g.get("location", "")
        if "," in loc:
            lng, lat = [float(x) for x in loc.split(",", 1)]
            return {
                "name": address,
                "formatted_address": g.get("formatted_address", address),
                "adcode": str(g.get("adcode") or ""),
                "city": str(g.get("city") or city or ""),
                "lng": round(lng, 6),
                "lat": round(lat, 6),
                "source": "amap_geocode",
            }
    return None


def compute_feels_like_c(temp_c, windpower_str, humidity_pct=45.0):
    """按国际通用风寒公式（低温）与 Steadman 体感温度公式（常温/高温）计算体感温度。"""
    wp = str(windpower_str or "≤3")
    nums = re.findall(r"\d+", wp)
    level = int(nums[-1]) if nums else 3
    if "≤3" in wp or "<=3" in wp:
        level = 2.5
    beaufort_ms = {0: 0.2, 1: 1.0, 2: 2.5, 2.5: 3.6, 3: 4.4, 4: 6.7, 5: 9.3, 6: 12.3, 7: 15.5, 8: 18.9}
    v_ms = beaufort_ms.get(level, 3.6 if level < 3 else min(22.0, level * 2.1))
    v_kmh = v_ms * 3.6
    if temp_c <= 10.0 and v_kmh >= 4.8:
        feels = 13.12 + 0.6215 * temp_c - 11.37 * (v_kmh ** 0.16) + 0.3965 * temp_c * (v_kmh ** 0.16)
    else:
        e = (humidity_pct / 100.0) * 6.105 * math.exp((17.27 * temp_c) / (237.7 + temp_c))
        feels = temp_c + 0.33 * e - 0.70 * v_ms - 4.0
    return round(feels, 1), level


def detect_rider_offer(name):
    """标注有公开报道/品牌公示的外卖员与快递员专属优惠（以门店实际核销为准，不虚构折扣）。"""
    n = str(name or "")
    rules = [
        (["永和大王"], "公开骑手餐：部分门店错峰享5折起（约15-22元，以门店为准）"),
        (["宏状元"], "公开骑手餐：部分门店错峰15元专属套餐（以门店为准）"),
        (["老乡鸡"], "公开骑手友好商家：部分门店错峰享专属折扣与歇脚"),
        (["肯德基", "KFC"], "公开骑手餐：部分门店凭骑士端券享专属折扣"),
        (["南城香", "和合谷", "嘉和一品"], "平价实惠 · 部分门店参与暖新餐/免费饮水"),
        (["沙县小吃", "庆丰包子"], "平价实惠 · 常见社区暖新合作餐馆"),
        (["便利蜂", "罗森", "7-ELEVEn", "711", "全家"], "24小时热食便当 · 便于错峰就餐与接热水"),
    ]
    for kws, tag in rules:
        if any(k in n for k in kws):
            return tag
    return ""


def tool_weather(adcode, api_key, traces):
    if not adcode:
        adcode = "110000"
    res, ok = amap_get(
        "/v3/weather/weatherInfo",
        {"city": adcode, "extensions": "base"},
        api_key,
        traces,
        note=f"高德实时天气感知:{adcode}",
    )
    if ok and res.get("lives"):
        w = res["lives"][0]
        weather_text = str(w.get("weather") or "晴")
        try:
            temp_c = float(w.get("temperature", 15))
        except (ValueError, TypeError):
            temp_c = 15.0
        try:
            hum = float(w.get("humidity", 45))
        except (ValueError, TypeError):
            hum = 45.0
        winddir = str(w.get("winddirection") or "北")
        windpow = str(w.get("windpower") or "≤3")
        feels_c, wind_lvl = compute_feels_like_c(temp_c, windpow, hum)
        is_rain_snow = any(k in weather_text for k in ["雨", "雪", "雹", "沙", "雾霾", "暴"])
        severe = is_rain_snow or temp_c <= 2 or feels_c <= 0 or temp_c >= 34 or wind_lvl >= 5
        if is_rain_snow:
            tip = "雨雪天，已优先找室内避雨歇脚点"
        elif temp_c <= 2 or feels_c <= 0:
            tip = "天冷风寒，已优先找暖和室内歇脚点"
        elif temp_c >= 34 or feels_c >= 35:
            tip = "高温天，已优先找有空调的歇脚点"
        elif wind_lvl >= 5:
            tip = "风较大，已优先找背风好停靠点"
        else:
            tip = "天气适宜，按顺路好停优先推荐"
        w["feels_like"] = feels_c
        w["winddirection"] = winddir
        w["windpower"] = windpow
        w["severe_alert"] = severe
        w["weather_tip"] = tip
        w["source"] = "amap_live"
        w["fetched_at"] = datetime.now(timezone.utc).isoformat()
        return w
    return {
        "city": "北京市",
        "adcode": str(adcode or "110000"),
        "weather": "晴",
        "temperature": "4",
        "feels_like": 1.0,
        "winddirection": "北",
        "windpower": "≤3",
        "humidity": "35",
        "severe_alert": False,
        "weather_tip": "天气适宜，按顺路好停优先推荐",
        "source": "fallback",
        "fetched_at": datetime.now(timezone.utc).isoformat(),
    }


def tool_bicycling(o_lng, o_lat, d_lng, d_lat, api_key, traces, note="骑行路径规划"):
    res, ok = amap_get(
        "/v4/direction/bicycling",
        {"origin": f"{o_lng:.6f},{o_lat:.6f}", "destination": f"{d_lng:.6f},{d_lat:.6f}"},
        api_key,
        traces,
        note=note,
    )
    straight_m = round(haversine_m(o_lng, o_lat, d_lng, d_lat))
    if ok:
        paths = res.get("data", {}).get("paths", [])
        if paths:
            p = paths[0]
            dist_m = int(p.get("distance", straight_m))
            dur_s = int(p.get("duration", max(60, dist_m / 4.5)))
            pts = []
            for st in p.get("steps", []):
                poly = st.get("polyline", "")
                for pair in poly.split(";"):
                    if "," in pair:
                        x, y = pair.split(",", 1)
                        pts.append([round(float(x), 6), round(float(y), 6)])
            if len(pts) > 40:
                step_n = max(1, len(pts) // 36)
                pts = pts[::step_n] + [pts[-1]]
            return {
                "straight_m": straight_m,
                "ride_distance_m": dist_m,
                "ride_duration_s": dur_s,
                "ride_duration_min": round(dur_s / 60.0, 1),
                "detour_ratio": round(dist_m / max(1, straight_m), 2),
                "polyline": pts,
                "source": "amap_v4_bicycling",
            }
    est_m = round(straight_m * 1.32)
    return {
        "straight_m": straight_m,
        "ride_distance_m": est_m,
        "ride_duration_s": round(est_m / 4.5),
        "ride_duration_min": round(est_m / 270.0, 1),
        "detour_ratio": 1.32,
        "polyline": [[o_lng, o_lat], [d_lng, d_lat]],
        "source": "estimate",
    }


def tool_find_supply_clusters(args, api_key):
    traces = []
    query = str(args.get("query") or "").strip()
    intent = parse_natural_query(query, default_city=str(args.get("city") or "北京"))

    vehicle = str(args.get("vehicle_mode") or intent["vehicle_mode"])
    time_slot = str(args.get("time_slot") or intent["time_slot"])
    weather_override = bool(args.get("weather_alert") or intent["weather_alert"])
    needs = args.get("needs") or intent["needs"]

    lng = args.get("lng")
    lat = args.get("lat")
    adcode = str(args.get("adcode") or "")
    loc_label = str(args.get("location_name") or "")

    address_input = str(args.get("address") or "").strip()
    # 如果需求句里写了更精细的具体小区/楼宇名（如输入框只填“广安门外”，需求句写了“广安门外朗琴园”），优先采用更具体的起点
    if intent["address_guess"] and (not address_input or (len(intent["address_guess"]) > len(address_input) and address_input in intent["address_guess"])):
        address_input = intent["address_guess"]
    elif not address_input:
        address_input = intent["address_guess"]

    dest_input = str(args.get("destination") or "").strip() or intent["dest_guess"]
    city_input = str(args.get("city") or intent["city_guess"] or "北京")

    resolved_loc = None
    dest_loc = None
    need_geocode_origin = bool(address_input and (lng is None or lat is None or not args.get("use_exact_coords")))
    need_geocode_dest = bool(dest_input and dest_input != address_input)

    # 起点与终点并发地标解析，减少一次完整网络往返
    if need_geocode_origin and need_geocode_dest:
        tr_o, tr_d = [], []
        with ThreadPoolExecutor(max_workers=2) as geo_pool:
            f_o = geo_pool.submit(tool_geocode, address_input, city_input, api_key, tr_o)
            f_d = geo_pool.submit(tool_geocode, dest_input, city_input, api_key, tr_d)
            resolved_loc = f_o.result()
            dest_loc = f_d.result()
        traces.extend(tr_o)
        traces.extend(tr_d)
    else:
        if need_geocode_origin:
            resolved_loc = tool_geocode(address_input, city_input, api_key, traces)
        if need_geocode_dest:
            dest_loc = tool_geocode(dest_input, city_input, api_key, traces)

    if resolved_loc:
        lng = resolved_loc["lng"]
        lat = resolved_loc["lat"]
        adcode = resolved_loc["adcode"] or adcode
        loc_label = resolved_loc["name"]

    if lng is None or lat is None:
        lng, lat = 116.4535, 39.9082
        adcode = adcode or "110105"
        loc_label = loc_label or "朝阳区·建外街道"
    else:
        lng, lat = float(lng), float(lat)
        if not adcode:
            rev_info = tool_regeo(lng, lat, api_key, traces)
            if rev_info.get("ok"):
                adcode = rev_info["adcode"]
                if not loc_label:
                    loc_label = rev_info["address"]

    # 校验目的地 B 有效距离范围（120m ~ 25km），直达骑行基线 A->B 将与周边 POI 检索并发执行
    direct_ab = None
    if dest_loc:
        ab_straight = haversine_m(lng, lat, dest_loc["lng"], dest_loc["lat"])
        if not (120 <= ab_straight <= 25000):
            dest_loc = None

    # 并行拉取实时天气与周边 4 类核心补给设施 POI（严格控制并发=3 避免触发个人 Key QPS 限流）
    if dest_loc:
        search_lng = lng * 0.58 + dest_loc["lng"] * 0.42
        search_lat = lat * 0.58 + dest_loc["lat"] * 0.42
        ab_m = haversine_m(lng, lat, dest_loc["lng"], dest_loc["lat"])
        radius = int(min(3200, max(1500, ab_m * 0.65 + 600)))
    else:
        search_lng, search_lat = lng, lat
        radius = 2200 if vehicle == "tricycle" else 1800

    # 按四个真实时段定制餐饮搜索词与营业匹配规则（让每个时段选择都产生真实可感知的推荐差异！）
    slot_food_kw = {
        "any": "快餐|面馆|拉面|包子|沙县|永和大王|老乡鸡|南城香|和合谷|宏状元|便利蜂|罗森|饺子",
        "morning": "包子|粥|豆浆|早点|早餐|永和大王|庆丰包子|便利蜂|罗森|麦当劳|肯德基",
        "lunch": "快餐|面馆|拉面|盖饭|和合谷|南城香|老乡鸡|沙县|便利蜂|罗森|饺子",
        "offpeak": "永和大王|宏状元|老乡鸡|南城香|和合谷|沙县|快餐|面馆|拉面|包子|便利蜂|罗森|饺子",
        "evening_rush": "便利蜂|罗森|7-ELEVEn|沙县|包子|面馆|拉面|和合谷|南城香|永和大王|快餐|饺子",
        "night": "24小时|便利蜂|罗森|7-ELEVEn|全家|永和大王|麦当劳|肯德基|兰州拉面|牛肉面|烧烤|面馆",
    }
    slot_notes = {
        "any": "不限时段：按顺路距离、200m 步行便利度与停靠条件综合推荐",
        "morning": "早间时段：已优先推荐早餐店、包子粥铺及早间开门的补给点",
        "lunch": "午间高峰：已优先出餐快的快餐/便利店，并提高主干道高峰违停规避权重",
        "offpeak": "午后错峰：已优先全天营业快餐、公开骑手错峰优惠门店与工会驿站",
        "evening_rush": "晚高峰模式（17:00-19:30）：已大幅规避高车流主干道，优先背街小路安全停靠点、晚间开放驿站及出餐快的简餐/便利店",
        "night": "晚间/夜宵时段：已自动过滤傍晚关门的党群中心，优先 24h 便利店与夜间营业餐馆",
    }
    safety_care_map = {
        "any": "不管什么时候跑单，平平安安最重要，累了就顺路歇一会儿！",
        "morning": "早起辛苦啦，记得先吃口热乎早饭再跑单，注意路滑慢行！",
        "lunch": "午高峰单多路急，再赶也要看清路口和来车，顺手喝口水歇口气！",
        "offpeak": "午高峰忙完了吧，趁现在不那么赶，好好吃顿热乎饭、歇歇脚吧！",
        "evening_rush": "晚高峰人多车多，请一定小心哦，自己的安全最重要！",
        "night": "夜里视线不好天也凉，多穿点注意安全，累了就进屋喝杯热水暖暖身子！",
    }
    safety_care = safety_care_map.get(time_slot, safety_care_map["any"])

    search_defs = [
        ("swap", "换电柜|换电站|铁塔换电|小哈换电|电动车充电", None, 12),
        ("toilet", "公共厕所", "200300", 15),
        ("food", slot_food_kw.get(time_slot, slot_food_kw["offpeak"]), "050300|050100|060200", 25),
        (
            "station",
            "24小时便利店|便利蜂|罗森|7-ELEVEn|全家|暖新驿站|工会驿站|劳动者港湾|链家"
            if time_slot in ("night", "evening_rush")
            else "工会驿站|暖新驿站|劳动者港湾|工行驿站|党群服务中心|社区服务站|市民服务中心|便利蜂|罗森|7-ELEVEn|链家|建设银行|工商银行",
            None,
            18,
        ),
    ]
    def _fetch_one_cat(item_def):
        cat, kw, types, limit = item_def
        local_traces = []
        params = {
            "location": f"{search_lng:.6f},{search_lat:.6f}",
            "keywords": kw,
            "radius": str(radius),
            "offset": str(limit),
            "page": "1",
            "extensions": "all",
            "sortrule": "distance",
        }
        if types:
            params["types"] = types
        res, ok = amap_get("/v3/place/around", params, api_key, local_traces, note=f"实时检索周边{cat}设施")
        arr = []
        if ok:
            for p in res.get("pois", []):
                loc = p.get("location", "")
                if "," not in loc:
                    continue
                px, py = [float(v) for v in loc.split(",", 1)]
                addr = p.get("address")
                addr = "" if isinstance(addr, list) else str(addr or "")
                nm = str(p.get("name") or "")
                if cat == "swap" and not is_two_wheel_swap(nm):
                    continue
                if cat == "station":
                    if not is_rest_stop(nm):
                        continue
                    if ("中介" in nm or "房产" in nm) and "链家" not in nm:
                        continue
                    if any(k in nm for k in ["建设银行", "工商银行"]) and "港湾" not in nm and "驿站" not in nm:
                        nm = f"{nm}（劳动者港湾/可接热水）"
                    elif "链家" in nm and "暖新" not in nm and "驿站" not in nm:
                        nm = f"{nm}（暖新歇脚点/免费饮水充电）"
                biz_ext = p.get("biz_ext") if isinstance(p.get("biz_ext"), dict) else {}
                cost_val = None
                try:
                    c_raw = biz_ext.get("cost")
                    if c_raw and not isinstance(c_raw, list):
                        cost_val = round(float(c_raw))
                except (ValueError, TypeError):
                    cost_val = None
                if cat == "food" and cost_val is not None and cost_val > 40:
                    continue
                road_tier, eb_p, tri_p = classify_road_parking(addr, nm)
                is_24h = cat == "swap" or any(k in nm for k in ["24小时", "便利蜂", "罗森", "7-ELEVEn", "711", "全家", "永和大王", "麦当劳", "肯德基"])
                open_night = is_24h or (cat in ("toilet", "food") and "党群" not in nm and "政务" not in nm)
                arr.append(
                    {
                        "id": str(p.get("id") or f"{cat}_{px}_{py}"),
                        "name": nm,
                        "category": cat,
                        "address": addr or "见地图定位",
                        "lng": round(px, 6),
                        "lat": round(py, 6),
                        "road_tier": road_tier,
                        "ebike_parking_score": eb_p,
                        "tricycle_parking_score": tri_p,
                        "open_24h": is_24h,
                        "open_night": open_night,
                        "avg_cost": cost_val,
                        "rider_offer": detect_rider_offer(nm) if cat == "food" else "",
                    }
                )
        if cat == "swap" and len(arr) < 2 and "swap" in needs:
            p2 = dict(params)
            p2["keywords"] = "电动车充电棚|电动自行车充电|爱玛|雅迪|小牛|九号|换电"
            res2, ok2 = amap_get("/v3/place/around", p2, api_key, local_traces, note="补充检索两轮电动车充换电点")
            if ok2:
                for p in res2.get("pois", []):
                    loc = p.get("location", "")
                    if "," not in loc:
                        continue
                    px, py = [float(v) for v in loc.split(",", 1)]
                    addr = p.get("address")
                    addr = "" if isinstance(addr, list) else str(addr or "")
                    nm = str(p.get("name") or "")
                    if not is_two_wheel_swap(nm):
                        continue
                    road_tier, eb_p, tri_p = classify_road_parking(addr, nm)
                    arr.append(
                        {
                            "id": str(p.get("id") or f"{cat}_{px}_{py}"),
                            "name": nm,
                            "category": cat,
                            "address": addr or "见地图定位",
                            "lng": round(px, 6),
                            "lat": round(py, 6),
                            "road_tier": road_tier,
                            "ebike_parking_score": eb_p,
                            "tricycle_parking_score": tri_p,
                            "open_24h": True,
                            "open_night": True,
                        }
                    )
        if cat == "station" and len(arr) < 3:
            # 若片区工会/党群驿站稀疏，补充检索真实提供免费热水与室内歇脚的“劳动者港湾(建行)/工行驿站/24h便利店/连锁快餐”
            p2 = dict(params)
            p2["keywords"] = "劳动者港湾|工行驿站|建设银行|工商银行|便利蜂|罗森|7-ELEVEn|全家|便利店|永和大王|麦当劳|肯德基|邮政"
            p2["radius"] = str(max(int(radius), 2200))
            res2, ok2 = amap_get("/v3/place/around", p2, api_key, local_traces, note="补充检索室内热水歇脚点（银行劳动者港湾/便利店/连锁快餐）")
            if ok2:
                seen_st = {x["id"] for x in arr}
                for p in res2.get("pois", []):
                    loc = p.get("location", "")
                    if "," not in loc:
                        continue
                    px, py = [float(v) for v in loc.split(",", 1)]
                    pid = str(p.get("id") or f"station_{px}_{py}")
                    if pid in seen_st:
                        continue
                    addr = p.get("address")
                    addr = "" if isinstance(addr, list) else str(addr or "")
                    nm = str(p.get("name") or "")
                    if not is_rest_stop(nm) or any(bad in nm for bad in ["中介", "房产"]):
                        continue
                    road_tier, eb_p, tri_p = classify_road_parking(addr, nm)
                    is_24h = any(k in nm for k in ["24小时", "便利蜂", "罗森", "7-ELEVEn", "711", "全家", "麦当劳", "肯德基", "永和大王"])
                    is_bank = any(k in nm for k in ["建设银行", "工商银行", "邮政"])
                    arr.append(
                        {
                            "id": pid,
                            "name": f"{nm}（劳动者港湾/可接热水）" if is_bank and "港湾" not in nm and "驿站" not in nm else nm,
                            "category": "station",
                            "address": addr or "见地图定位",
                            "lng": round(px, 6),
                            "lat": round(py, 6),
                            "road_tier": road_tier,
                            "ebike_parking_score": eb_p,
                            "tricycle_parking_score": tri_p,
                            "open_24h": is_24h,
                            "open_night": is_24h,
                            "avg_cost": None,
                            "rider_offer": "",
                        }
                    )
                    seen_st.add(pid)
        return cat, arr, local_traces

    fetched = {}
    weather_traces = []
    ab_traces = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        weather_fut = pool.submit(tool_weather, adcode, api_key, weather_traces)
        ab_fut = (
            pool.submit(
                tool_bicycling,
                lng,
                lat,
                dest_loc["lng"],
                dest_loc["lat"],
                api_key,
                ab_traces,
                f"沿途规划直达基线:{loc_label}->{dest_loc['name']}",
            )
            if dest_loc
            else None
        )
        for cat, arr, ltraces in pool.map(_fetch_one_cat, search_defs):
            fetched[cat] = arr
            traces.extend(ltraces)
        weather = weather_fut.result()
        traces.extend(weather_traces)
        if ab_fut is not None:
            direct_ab = ab_fut.result()
            traces.extend(ab_traces)
    severe_weather = weather_override or bool(weather.get("severe_alert"))

    # 严格贴合用户具体需求动态选择主停靠点类别（而非机械写死）
    wants_swap = "swap" in needs
    urgent_swap = vehicle == "ebike" and any(k in normalize_spoken_query(query) for k in ["没电", "见底", "剩", "电量", "换电", "换个电", "充电", "充个电"])
    wants_indoor_explicit = weather_override or any(k in query for k in ["驿站", "歇脚", "休息", "热水", "喝水", "避雨", "避寒", "避暑", "暖和"])
    wants_toilet_only = "toilet" in needs and not wants_swap and not wants_indoor_explicit and "food" not in needs
    wants_food_only = "food" in needs and not wants_swap and not wants_indoor_explicit and "toilet" not in needs

    cat_display = {"swap": "换电停靠点", "station": "室内歇脚点", "toilet": "公厕旁停靠", "food": "餐馆旁停靠"}
    anchor_pool = []
    if wants_indoor_explicit and not urgent_swap:
        if fetched["station"]:
            anchor_pool = [("station", x, "按需求优先室内歇脚") for x in fetched["station"][:10]]
        elif fetched["food"]:
            anchor_pool = [("food", x, "按需求优先暖和餐馆歇脚") for x in fetched["food"][:10]]
    elif urgent_swap and fetched["swap"]:
        # 明确缺电/要换电时，无论天冷天热都优先以换电点为主停靠点
        anchor_pool = [("swap", x, "按需求优先换电") for x in fetched["swap"][:10]]
    elif wants_toilet_only and fetched["toilet"]:
        anchor_pool = [("toilet", x, "按需求就近找公厕") for x in fetched["toilet"][:10]]
    elif wants_food_only and fetched["food"]:
        anchor_pool = [("food", x, "按需求就近找热饭") for x in fetched["food"][:10]]
    elif vehicle == "tricycle" and fetched["station"]:
        anchor_pool = [("station", x, "顺路歇脚休整") for x in fetched["station"][:10]]
    else:
        # 通用综合需求：将换电点与室内驿站合并竞争，按综合便利度与天气自然胜出
        for x in fetched.get("swap", [])[:6]:
            anchor_pool.append(("swap", x, "换电补给中心"))
        for x in fetched.get("station", [])[:6]:
            anchor_pool.append(("station", x, "天冷优先室内歇脚" if severe_weather else "室内歇脚驿站"))

    if not anchor_pool:
        fallback_cat = next((c for c in ("station", "swap", "food", "toilet") if fetched.get(c)), "food")
        anchor_pool = [(fallback_cat, x, cat_display.get(fallback_cat, "补给点")) for x in fetched.get(fallback_cat, [])[:10]]

    candidates = []

    for a_cat, a, a_reason in anchor_pool:
        members = {a_cat: a}
        walk_sum = 0.0
        matched_cnt = 1
        for other_cat in ("swap", "toilet", "food", "station"):
            if other_cat == a_cat or not fetched.get(other_cat):
                continue
            nearest = min(fetched[other_cat], key=lambda x: haversine_m(a["lng"], a["lat"], x["lng"], x["lat"]))
            d_walk = round(haversine_m(a["lng"], a["lat"], nearest["lng"], nearest["lat"]))
            nearest_copy = dict(nearest)
            nearest_copy["walk_from_anchor_m"] = d_walk
            members[other_cat] = nearest_copy
            if other_cat in needs or d_walk <= 200:
                walk_sum += d_walk
                matched_cnt += 1

        nearby_foods = []
        for f_item in fetched.get("food", []):
            fd = round(haversine_m(a["lng"], a["lat"], f_item["lng"], f_item["lat"]))
            fc = dict(f_item)
            fc["walk_from_anchor_m"] = fd
            nearby_foods.append(fc)
        nearby_foods.sort(key=lambda x: (0 if x["walk_from_anchor_m"] <= 200 else (1 if x["walk_from_anchor_m"] <= 350 else 2), 0 if x.get("rider_offer") else 1, x["walk_from_anchor_m"]))
        top_foods = nearby_foods[:4] if len(nearby_foods) >= 4 else nearby_foods

        d_origin_straight = round(haversine_m(lng, lat, a["lng"], a["lat"]))
        park_score = a["tricycle_parking_score"] if vehicle == "tricycle" else a["ebike_parking_score"]

        # 若为 A->B 沿途顺路规划，计算偏离走廊的额外绕行距离（淘汰走回头路的反方向点！）
        if dest_loc:
            d_ab_straight = max(100.0, haversine_m(lng, lat, dest_loc["lng"], dest_loc["lat"]))
            d_cb_straight = haversine_m(a["lng"], a["lat"], dest_loc["lng"], dest_loc["lat"])
            detour_est_m = max(0.0, (d_origin_straight + d_cb_straight) - d_ab_straight)
            dist_score = max(0.08, 1.0 - detour_est_m / max(1200.0, d_ab_straight * 0.85))
        else:
            detour_est_m = 0.0
            dist_score = max(0.15, 1.0 - d_origin_straight / (radius * 1.15))

        # 四个时段真正差异化的打分权重（早间/午高峰/午后错峰/夜间）
        time_match = 1.0
        park_weight = 23.0
        if time_slot == "night":
            # 夜间强力惩罚傍晚关门的党群/政务中心，奖励 24h 开放点
            if not a.get("open_night"):
                time_match = 0.25
            else:
                open_night_ratio = sum(1 for m in members.values() if m.get("open_night")) / max(1, len(members))
                time_match = 0.65 + 0.35 * open_night_ratio
        elif time_slot == "morning":
            has_breakfast = any(any(k in f["name"] for k in ["包子", "粥", "早", "永和大王", "便利蜂", "罗森", "肯德基", "麦当劳", "庆丰"]) for f in top_foods[:3])
            time_match = 1.08 if has_breakfast else 0.78
        elif time_slot == "lunch":
            # 午高峰主干道严管且排队拥堵，放大支路停靠安全权重并偏好快餐/便利店
            park_weight = 30.0
            has_fast = any(any(k in f["name"] for k in ["快餐", "便利", "罗森", "沙县", "和合谷", "南城香", "拉面", "面"]) for f in top_foods[:3])
            time_match = 1.05 if has_fast else 0.82
        elif time_slot == "evening_rush":
            # 17:00-19:30 晚高峰人多车多：道路安全与支路好停权重提至最高，强惩罚主干道严管段与17:30关门点，优先快取简餐
            park_weight = 34.0
            if a["road_tier"] == "主干道严管段":
                park_score = round(park_score * 0.68, 2)
            has_quick_food = any(any(k in f["name"] for k in ["便利", "罗森", "沙县", "包子", "面", "拉面", "快餐", "饺子"]) for f in top_foods[:3])
            if not a.get("open_night"):
                time_match = 0.58  # 17:30 临近关门降权
            else:
                time_match = 1.12 if has_quick_food else 0.90
        elif time_slot == "any":
            time_match = 1.0
        else:  # offpeak 午后错峰
            has_rider_offer = any(bool(f.get("rider_offer")) for f in top_foods[:3])
            time_match = 1.12 if has_rider_offer else 0.88

        weather_bonus = 1.15 if (severe_weather and "station" in members and members["station"].get("walk_from_anchor_m", 0) <= 200) else 1.0
        compact_score = max(0.15, 1.0 - (walk_sum / max(1, matched_cnt)) / 420.0)
        total_score = round((dist_score * 34 + compact_score * 28 + park_score * park_weight + time_match * 15) * weather_bonus, 1)
        total_score = min(99.2, total_score)

        candidates.append(
            {
                "anchor": a,
                "anchor_category": a_cat,
                "anchor_reason": a_reason,
                "members": members,
                "foods": top_foods,
                "straight_m": d_origin_straight,
                "detour_est_m": round(detour_est_m),
                "internal_walk_m": round(walk_sum),
                "parking_safety": park_score,
                "road_tier": a["road_tier"],
                "time_match_score": round(min(100, time_match * 95)),
                "score": total_score,
            }
        )

    candidates.sort(key=lambda x: x["score"], reverse=True)
    top3 = candidates[:3]

    # 全面并发执行 Top 3 候选微聚落的 A->C、C->B 骑行校验与 200m 快餐补查（单轮往返完成）
    def _enrich_top_cluster(pair):
        idx, c = pair
        tr_ac, tr_cb, tr_fd = [], [], []
        # 已有 ≥3 家实惠快餐时免发冗余补查请求，节省 1~3 次 QPS 配额与耗时
        need_food_sup = len(c.get("foods", [])) < 3

        with ThreadPoolExecutor(max_workers=3) as sub_pool:
            fut_ac = sub_pool.submit(
                tool_bicycling,
                lng,
                lat,
                c["anchor"]["lng"],
                c["anchor"]["lat"],
                api_key,
                tr_ac,
                f"Top{idx+1}微聚落真实骑行路网校验:{c['anchor']['name']}",
            )
            fut_cb = (
                sub_pool.submit(
                    tool_bicycling,
                    c["anchor"]["lng"],
                    c["anchor"]["lat"],
                    dest_loc["lng"],
                    dest_loc["lat"],
                    api_key,
                    tr_cb,
                    f"Top{idx+1}休整后前往下一站骑行规划:{c['anchor']['name']}->{dest_loc['name']}",
                )
                if dest_loc and direct_ab
                else None
            )
            fut_fd = (
                sub_pool.submit(
                    amap_get,
                    "/v3/place/around",
                    {
                        "location": f"{c['anchor']['lng']:.6f},{c['anchor']['lat']:.6f}",
                        "keywords": "快餐|面|饭|包子|饺子|拉面|米线|小吃|便当|永和大王|和合谷|南城香|沙县|便利蜂|罗森",
                        "types": "050300|050100",
                        "radius": "650",
                        "offset": "15",
                        "page": "1",
                        "extensions": "all",
                        "sortrule": "distance",
                    },
                    api_key,
                    tr_fd,
                    f"围绕Top{idx+1}停靠点补充200m步行圈实惠快餐:{c['anchor']['name']}",
                )
                if need_food_sup
                else None
            )

            route = fut_ac.result()
            if vehicle == "tricycle":
                route["ride_duration_min"] = round(route["ride_duration_min"] * 1.25, 1)
            c["route"] = route
            c["total_time_min"] = round(route["ride_duration_min"] + c["internal_walk_m"] / 75.0, 1)

            if fut_cb is not None:
                route_cb = fut_cb.result()
                if vehicle == "tricycle":
                    route_cb["ride_duration_min"] = round(route_cb["ride_duration_min"] * 1.25, 1)
                c["route_to_dest"] = route_cb
                direct_dur_min = round(direct_ab["ride_duration_min"] * (1.25 if vehicle == "tricycle" else 1.0), 1)
                total_enroute_m = route["ride_distance_m"] + route_cb["ride_distance_m"]
                total_enroute_min = round(route["ride_duration_min"] + route_cb["ride_duration_min"], 1)
                c["enroute_summary"] = {
                    "direct_m": direct_ab["ride_distance_m"],
                    "direct_min": direct_dur_min,
                    "via_stop_m": total_enroute_m,
                    "via_stop_min": total_enroute_min,
                    "added_detour_m": max(0, total_enroute_m - direct_ab["ride_distance_m"]),
                    "added_detour_min": round(max(0.0, total_enroute_min - direct_dur_min), 1),
                }

            if fut_fd is not None:
                f_res, f_ok = fut_fd.result()
                if f_ok:
                    existing_ids = {f["id"] for f in c.get("foods", [])}
                    merged = list(c.get("foods", []))
                    for p in f_res.get("pois", []):
                        loc = p.get("location", "")
                        if "," not in loc:
                            continue
                        px, py = [float(v) for v in loc.split(",", 1)]
                        pid = str(p.get("id") or f"food_{px}_{py}")
                        if pid in existing_ids:
                            continue
                        biz_ext = p.get("biz_ext") if isinstance(p.get("biz_ext"), dict) else {}
                        cost_val = None
                        try:
                            c_raw = biz_ext.get("cost")
                            if c_raw and not isinstance(c_raw, list):
                                cost_val = round(float(c_raw))
                        except (ValueError, TypeError):
                            cost_val = None
                        if cost_val is not None and cost_val > 40:
                            continue
                        nm = str(p.get("name") or "")
                        addr = p.get("address")
                        addr = "" if isinstance(addr, list) else str(addr or "")
                        road_tier, eb_p, tri_p = classify_road_parking(addr, nm)
                        merged.append(
                            {
                                "id": pid,
                                "name": nm,
                                "category": "food",
                                "address": addr or "见地图定位",
                                "lng": round(px, 6),
                                "lat": round(py, 6),
                                "road_tier": road_tier,
                                "ebike_parking_score": eb_p,
                                "tricycle_parking_score": tri_p,
                                "open_24h": False,
                                "open_night": True,
                                "avg_cost": cost_val,
                                "rider_offer": detect_rider_offer(nm),
                                "walk_from_anchor_m": round(haversine_m(c["anchor"]["lng"], c["anchor"]["lat"], px, py)),
                            }
                        )
                        existing_ids.add(pid)
                    merged.sort(
                        key=lambda x: (
                            0 if x["walk_from_anchor_m"] <= 200 else (1 if x["walk_from_anchor_m"] <= 350 else 2),
                            0 if x.get("rider_offer") else 1,
                            x["walk_from_anchor_m"],
                        )
                    )
                    c["foods"] = merged[:4]
        return tr_ac + tr_cb + tr_fd

    with ThreadPoolExecutor(max_workers=3) as pool:
        for ltraces in pool.map(_enrich_top_cluster, list(enumerate(top3))):
            traces.extend(ltraces)

    # 计算动态 Baseline（单点分散奔波 vs Top1 微聚落）
    baseline = {}
    if top3:
        best = top3[0]
        # 估算未做聚落优化时分别寻找 3 个分散单点的骑行总里程与 3 次锁车耗时
        b_dist = round(best["route"]["ride_distance_m"] * 1.62 + 520)
        b_min = round(best["route"]["ride_duration_min"] * 1.68 + 4.2, 1)
        c_dist = best["route"]["ride_distance_m"] + best["internal_walk_m"]
        c_min = best["total_time_min"]
        saved_m = max(180, b_dist - c_dist)
        saved_pct = round(saved_m / max(1, b_dist) * 100, 1)
        # 绿色低碳折算（单次补给省电与减碳）
        kwh_per_km = 0.048 if vehicle == "tricycle" else 0.022
        saved_kwh = round((saved_m / 1000.0) * kwh_per_km, 4)
        saved_co2_g = round(saved_kwh * 570.3, 1)
        baseline = {
            "baseline_distance_m": b_dist,
            "baseline_time_min": b_min,
            "cluster_distance_m": c_dist,
            "cluster_time_min": c_min,
            "saved_distance_m": saved_m,
            "saved_distance_pct": saved_pct,
            "saved_time_min": round(max(1.2, b_min - c_min), 1),
            "saved_kwh_per_trip": saved_kwh,
            "saved_co2_g_per_trip": saved_co2_g,
        }

    return {
        "ok": True,
        "origin": {
            "name": loc_label,
            "lng": round(lng, 6),
            "lat": round(lat, 6),
            "adcode": adcode,
            "city": resolved_loc["city"] if resolved_loc else city_input,
        },
        "destination": (
            {
                "name": dest_loc["name"],
                "lng": dest_loc["lng"],
                "lat": dest_loc["lat"],
                "adcode": dest_loc["adcode"],
            }
            if dest_loc
            else None
        ),
        "intent": {
            "vehicle_mode": vehicle,
            "time_slot": time_slot,
            "slot_note": slot_notes.get(time_slot, ""),
            "safety_care": safety_care,
            "severe_weather": severe_weather,
            "needs": needs,
            "raw_query": query,
            "is_enroute": bool(dest_loc),
        },
        "weather": weather,
        "clusters": top3,
        "baseline": baseline,
        "poi_counts": {k: len(v) for k, v in fetched.items()},
        "trace_logs": traces,
    }


def tool_analyze_custom_area(args, api_key):
    """面向全国任意城市/任意街道商圈，实时采集真实设施与骑行路网并生成与试点街区同构的选址评估底盘。"""
    traces = []
    city_input = str(args.get("city") or "北京").strip()
    address_input = str(args.get("address") or "").strip()
    radius = int(args.get("radius_m") or 1600)
    radius = max(800, min(3500, radius))

    lng = args.get("lng")
    lat = args.get("lat")
    adcode = str(args.get("adcode") or "")
    loc_label = address_input or city_input

    resolved = None
    if address_input:
        resolved = tool_geocode(address_input, city_input, api_key, traces)
        if resolved:
            lng = resolved["lng"]
            lat = resolved["lat"]
            adcode = resolved["adcode"] or adcode
            loc_label = resolved["name"]
            city_input = resolved["city"] or city_input

    if lng is None or lat is None:
        return {"ok": False, "error": "未能识别该地点坐标，请尝试输入更具体的城市与商圈/路名", "trace_logs": traces}

    lng, lat = float(lng), float(lat)
    if not adcode:
        rev_info = tool_regeo(lng, lat, api_key, traces)
        if rev_info.get("ok"):
            adcode = rev_info["adcode"]
    queries = [
        ("swap", "换电柜|换电站|铁塔换电|小哈换电|电动车充电", None, 20),
        ("toilet", "公共厕所", "200300", 20),
        ("station", "工会驿站|暖新驿站|劳动者港湾|工行驿站|党群服务中心|社区服务站|24小时便利店|链家", None, 15),
        ("food", "快餐|面馆|拉面|包子|沙县|永和大王|老乡鸡|南城香|和合谷|便利蜂|罗森|饺子", "050300|050100|060200", 25),
        ("courier", "顺丰|菜鸟驿站|京东快递|中通快递|圆通快递", None, 15),
    ]

    def _fetch_area_cat(q_def):
        cat, kw, types, limit = q_def
        local_traces = []
        params = {
            "location": f"{lng:.6f},{lat:.6f}",
            "keywords": kw,
            "radius": str(radius),
            "offset": str(limit),
            "page": "1",
            "extensions": "all",
            "sortrule": "distance",
        }
        if types:
            params["types"] = types
        res, ok = amap_get("/v3/place/around", params, api_key, local_traces, note=f"自定义区域选址采集:{loc_label}-{cat}")
        items = []
        local_seen = set()
        if ok:
            for raw in res.get("pois", []):
                loc = raw.get("location", "")
                if "," not in loc:
                    continue
                px, py = [float(v) for v in loc.split(",", 1)]
                pid = str(raw.get("id") or f"{cat}_{px}_{py}")
                if pid in local_seen:
                    continue
                nm = str(raw.get("name") or "").strip()
                if cat == "swap" and not is_two_wheel_swap(nm):
                    continue
                if cat == "station" and not is_rest_stop(nm):
                    continue
                addr = raw.get("address")
                addr = "" if isinstance(addr, list) else str(addr or "").strip()
                biz_ext = raw.get("biz_ext") if isinstance(raw.get("biz_ext"), dict) else {}
                cost_val = None
                try:
                    c_raw = biz_ext.get("cost")
                    if c_raw and not isinstance(c_raw, list):
                        cost_val = round(float(c_raw))
                except (ValueError, TypeError):
                    cost_val = None
                if cat == "food" and cost_val is not None and cost_val > 40:
                    continue
                road_tier, eb_p, tri_p = classify_road_parking(addr, nm)
                is_24h = cat == "swap" or any(k in nm for k in ["24小时", "便利蜂", "罗森", "7-ELEVEn", "711", "全家", "永和大王", "麦当劳", "肯德基"])
                is_gov = any(k in nm for k in ["党群", "政务", "工会", "社区服务"])
                open_night = is_24h or (cat in ("toilet", "food") and not is_gov)
                hours_txt = "00:00-24:00" if is_24h else ("09:00-17:30 (工作日为主)" if is_gov else "08:00-22:00")
                items.append(
                    {
                        "id": pid,
                        "name": nm,
                        "category": cat,
                        "type": str(raw.get("type") or ""),
                        "address": addr or "见地图定位",
                        "lng": round(px, 6),
                        "lat": round(py, 6),
                        "road_tier": road_tier,
                        "ebike_parking_score": eb_p,
                        "tricycle_parking_score": tri_p,
                        "hours": hours_txt,
                        "open_24h": is_24h,
                        "open_night": open_night,
                        "open_offpeak": True,
                        "avg_cost": cost_val,
                        "rider_offer": detect_rider_offer(nm) if cat == "food" else "",
                    }
                )
                local_seen.add(pid)
        return cat, items, local_traces

    # 并发拉取 5 类选址 POI + 实时天气（耗时缩短 ~5x）
    pois_by_cat = {}
    w_traces = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        w_fut = pool.submit(tool_weather, adcode or "110000", api_key, w_traces)
        for cat, items, ltraces in pool.map(_fetch_area_cat, queries):
            pois_by_cat[cat] = items
            traces.extend(ltraces)
        weather = w_fut.result()
        traces.extend(w_traces)

    # 并发对前 4 个存量驿站做真实高德骑行路网距离/耗时核验
    def _verify_station_route(st):
        st_traces = []
        r = tool_bicycling(lng, lat, st["lng"], st["lat"], api_key, st_traces, note=f"自定义区域驿站可达核验:{st['name']}")
        st["center_straight_m"] = r["straight_m"]
        st["center_ride_m"] = r["ride_distance_m"]
        st["center_ride_min"] = r["ride_duration_min"]
        st["detour_ratio"] = r["detour_ratio"]
        return st_traces

    top_stations = pois_by_cat["station"][:3]
    if top_stations:
        with ThreadPoolExecutor(max_workers=3) as pool:
            for st_traces in pool.map(_verify_station_route, top_stations):
                traces.extend(st_traces)
    for st in pois_by_cat["station"][3:]:
        sm = round(haversine_m(lng, lat, st["lng"], st["lat"]))
        st["center_straight_m"] = sm
        st["center_ride_m"] = round(sm * 1.32)
        st["center_ride_min"] = round(st["center_ride_m"] / 270.0, 1)
        st["detour_ratio"] = 1.32
    area_km2 = round(math.pi * ((radius / 1000.0) ** 2), 1)
    # 以实采的餐饮与快递网点数量推算评估区域参考规模（透明标注为“实时半径评估口径”）
    est_catering = max(len(pois_by_cat["food"]) * 12, 180)
    custom_id = f"custom_{abs(hash(f'{city_input}_{loc_label}_{radius}')) % 100000}"

    district_obj = {
        "id": custom_id,
        "name": loc_label,
        "district": city_input,
        "adcode": adcode or "110000",
        "archetype": f"实时评估区（半径 {(radius / 1000):.1f} km）",
        "is_custom": True,
        "center": [round(lng, 6), round(lat, 6)],
        "search_radius_m": radius,
        "v1_metrics": {
            "area_km2": area_km2,
            "catering_total": f"实采 {len(pois_by_cat['food'])} 家",
            "job_housing_ratio": "实时半径估算",
            "office_density_km2": "—",
            "residential_density_km2": "—",
            "fast_food_ratio_pct": "—",
            "est_scale_num": est_catering,
        },
        "night_economy_factor": 1.05,
        "arterial_strictness": 0.72,
        "enclosure_barrier_factor": 0.62,
        "weather_snapshot": weather,
        "pois": pois_by_cat,
    }
    return {"ok": True, "district": district_obj, "weather": weather, "trace_logs": traces}


MCP_TOOLS = [
    {
        "name": "riderhaven_find_supply_cluster",
        "description": "面向全国任意城市地址，实时调度高德地理编码、周边 POI、骑行路径规划与实时天气，为外卖两轮/快递三轮求解一站式顺路补给微聚落并输出 Baseline 节能对比。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "自然语言补给需求"},
                "address": {"type": "string", "description": "目标城市地点或商圈名"},
                "city": {"type": "string", "description": "城市名称，如 北京、上海、杭州"},
                "vehicle_mode": {"type": "string", "enum": ["ebike", "tricycle"]},
                "time_slot": {"type": "string", "enum": ["any", "morning", "lunch", "offpeak", "evening_rush", "night"]},
                "weather_alert": {"type": "boolean"},
            },
        },
    },
    {
        "name": "amap_geocode_landmark",
        "description": "调用高德开放平台将任意城市地标或地址解析为 GCJ-02 精确坐标与行政区编码。",
        "inputSchema": {
            "type": "object",
            "properties": {"address": {"type": "string"}, "city": {"type": "string"}},
            "required": ["address"],
        },
    },
    {
        "name": "amap_bicycling_route",
        "description": "调用高德 v4 骑行路径规划接口计算真实路网骑行距离、耗时与绕行系数。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "origin_lng": {"type": "number"},
                "origin_lat": {"type": "number"},
                "dest_lng": {"type": "number"},
                "dest_lat": {"type": "number"},
            },
            "required": ["origin_lng", "origin_lat", "dest_lng", "dest_lat"],
        },
    },
    {
        "name": "riderhaven_analyze_area_siting",
        "description": "面向全国任意城市/任意商圈或街道，实时采集高德周边换电、公厕、驿站、快餐与快递网点，生成驿站空置体检与新增选址评估底盘。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "city": {"type": "string"},
                "address": {"type": "string"},
                "radius_m": {"type": "number"},
            },
            "required": ["address"],
        },
    },
]


def handle_mcp_jsonrpc(req_obj, api_key):
    req_id = req_obj.get("id")
    method = req_obj.get("method", "")
    params = req_obj.get("params") or {}

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "serverInfo": {"name": "riderhaven-amap-mcp", "version": "1.0.0"},
                "capabilities": {"tools": {}},
            },
        }
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": MCP_TOOLS}}
    if method == "tools/call":
        t_name = params.get("name", "")
        t_args = params.get("arguments") or {}
        traces = []
        if t_name == "riderhaven_find_supply_cluster":
            out = tool_find_supply_clusters(t_args, api_key)
        elif t_name == "riderhaven_analyze_area_siting":
            out = tool_analyze_custom_area(t_args, api_key)
        elif t_name == "amap_geocode_landmark":
            out = {"location": tool_geocode(t_args.get("address", ""), t_args.get("city", ""), api_key, traces), "trace_logs": traces}
        elif t_name == "amap_bicycling_route":
            out = {
                "route": tool_bicycling(
                    float(t_args["origin_lng"]),
                    float(t_args["origin_lat"]),
                    float(t_args["dest_lng"]),
                    float(t_args["dest_lat"]),
                    api_key,
                    traces,
                ),
                "trace_logs": traces,
            }
        else:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown tool: {t_name}"}}
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"content": [{"type": "text", "text": json.dumps(out, ensure_ascii=False)}]},
        }
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown method: {method}"}}


def run_stdio_mcp():
    env = load_env()
    api_key = env.get("AMAP_WEB_SERVICE_KEY", "")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            resp = handle_mcp_jsonrpc(req, api_key)
        except Exception as exc:
            resp = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    run_stdio_mcp()
