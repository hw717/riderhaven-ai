#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
暖途智驿 (RiderHaven AI) - 全链路自动化测试与性能基准脚本
覆盖：安全防泄漏、文案洁净度、MCP JSON-RPC 2.0、全国实时顺路规划（含缓存提速测速）、
A->C->B 顺路逻辑、晚高峰暖心提示、跨城选址实时评估与定位接口。
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE_URL = "http://127.0.0.1:8765"
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CAR_EV_BAD = ["汽车充电", "特斯拉", "蔚来", "小鹏", "理想", "特来电", "星星充电", "国家电网", "中国石化", "中国石油"]
STATION_BAD = ["医院", "卫生服务", "诊所", "门诊", "药房", "药店", "急救", "派出所", "公安局", "交警", "家政", "保洁", "物业"]


def load_web_key():
    env_path = os.path.join(ROOT_DIR, ".env")
    if not os.path.exists(env_path):
        return ""
    with open(env_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("AMAP_WEB_SERVICE_KEY="):
                return line.split("=", 1)[1].strip()
    return ""


def http_req(path, method="GET", payload=None, timeout=30):
    url = BASE_URL + path
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            elapsed = time.perf_counter() - t0
            return resp.status, body, elapsed
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        elapsed = time.perf_counter() - t0
        return e.code, body, elapsed


def main():
    failures = []
    timings = []

    def check(name, cond, detail=""):
        status = "PASS" if cond else "FAIL"
        print(f"[{status}] {name}" + (f" — {detail}" if detail else ""))
        if not cond:
            failures.append(f"{name}: {detail}")

    print("=" * 68)
    print("  暖途智驿 (RiderHaven AI) 全链路自动化测试与性能基准")
    print("=" * 68)

    # 1. 基础端点与安全边界
    code, body, _ = http_req("/api/health")
    check("健康检查 GET /api/health", code == 200 and '"ok"' in body, f"HTTP {code}")

    code, body, _ = http_req("/")
    check("首页静态渲染 GET /", code == 200 and "暖途智驿" in body, f"HTTP {code}, {len(body)} bytes")

    code, _, _ = http_req("/favicon.ico")
    check("Favicon 无报错 GET /favicon.ico", code in (200, 204), f"HTTP {code}")

    code, _, _ = http_req("/.env")
    check("私有密钥防访问 GET /.env", code in (403, 404), f"HTTP {code}")

    code, _, _ = http_req("/../.env")
    check("目录穿越拦截 GET /../.env", code in (400, 403, 404), f"HTTP {code}")

    web_key = load_web_key()
    code, body, _ = http_req("/api/config")
    cfg = json.loads(body) if code == 200 else {}
    leaked = bool(web_key and web_key in body)
    check(
        "前端配置隔离 GET /api/config",
        code == 200 and bool(cfg.get("jsApiKey")) and not leaked,
        f"jsApiKey已下发, 服务端Key零泄露={not leaked}",
    )

    # 2. 用户可见文案洁净度检查
    forbidden_ui = ["小哥", "室内避险模式", "一键拉起", "Baseline 实测", "口径·局限·跨城复用", "两轮电瓶车", "电动三轮车", "支路/社区微空间"]
    ui_files = [
        "index.html",
        "src/app.js",
        "src/spatialAlgo.js",
        "mcp_server.py",
        "api/agent/plan.js",
        "api/sandbox/analyze.js",
    ]
    ui_hits = []
    for rel in ui_files:
        fp = os.path.join(ROOT_DIR, rel)
        if not os.path.exists(fp):
            continue
        with open(fp, "r", encoding="utf-8") as f:
            txt = f.read()
        for word in forbidden_ui:
            if word in txt:
                ui_hits.append(f"{rel} 包含 '{word}'")
    check("全端文案洁净度扫描（无AI黑话/无性别偏见/无旧术语）", not ui_hits, "0 命中" if not ui_hits else "; ".join(ui_hits))

    # 3. MCP JSON-RPC 2.0 协议测试
    code, body, dt = http_req("/api/mcp", "POST", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    j = json.loads(body) if code == 200 else {}
    check("MCP initialize 握手", code == 200 and "result" in j, f"{dt:.2f}s")

    code, body, dt = http_req("/api/mcp", "POST", {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
    j = json.loads(body) if code == 200 else {}
    tools = j.get("result", {}).get("tools", [])
    check("MCP tools/list 工具发现", len(tools) == 4, f"发现 {len(tools)} 个工具: {[t['name'] for t in tools]}")

    code, body, dt = http_req(
        "/api/mcp",
        "POST",
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "amap_geocode_landmark", "arguments": {"city": "北京", "address": "中关村"}}},
    )
    j3 = json.loads(body) if code == 200 else {}
    mcp_text = j3.get("result", {}).get("content", [{}])[0].get("text", "")
    mcp_loc = (json.loads(mcp_text) if mcp_text else {}).get("location") or {}
    check(
        "MCP tools/call 地标解析",
        code == 200 and bool(mcp_loc.get("lng")) and bool(mcp_loc.get("lat")),
        f"{dt:.2f}s | {mcp_loc.get('name')} ({mcp_loc.get('lng')}, {mcp_loc.get('lat')})",
    )

    # 4. 实时推荐场景 1：中关村换电（冷查询 + 缓存命中双测速）
    payload1 = {"city": "北京", "address": "中关村", "vehicle_mode": "ebike", "query": "剩15%电想换电和吃点实惠的", "time_slot": "any"}
    code, body, dt_cold = http_req("/api/agent/plan", "POST", payload1)
    r1 = json.loads(body) if code == 200 else {}
    clusters1 = r1.get("clusters", [])
    min_foods1 = min((len(c.get("foods", [])) for c in clusters1), default=0)
    bad_ev = [
        c.get("anchor", {}).get("name", "")
        for c in clusters1
        if any(b in c.get("anchor", {}).get("name", "") for b in CAR_EV_BAD)
    ]
    w1 = r1.get("weather") or {}
    has_full_weather = all(k in w1 for k in ("weather", "temperature", "feels_like", "winddirection", "windpower"))
    timings.append(("场景1-中关村换电(首次实时)", dt_cold))
    check(
        "场景1：中关村换电（需求适配+备选≥3快餐+无四轮车桩+完整天气）",
        code == 200
        and len(clusters1) >= 2
        and clusters1[0].get("anchor_category") == "swap"
        and min_foods1 >= 3
        and not bad_ev
        and has_full_weather,
        f"耗时 {dt_cold:.2f}s | 主推={clusters1[0].get('anchor', {}).get('name') if clusters1 else '无'} | 备选最少快餐={min_foods1}家 | 天气={w1.get('weather')} {w1.get('temperature')}℃ 体感{w1.get('feels_like')}℃",
    )

    code, _, dt_hit = http_req("/api/agent/plan", "POST", payload1)
    timings.append(("场景1-中关村换电(二次缓存命中)", dt_hit))
    check(
        "场景1 缓存加速校验",
        code == 200 and dt_hit < 0.25,
        f"二次查询仅 {dt_hit*1000:.1f} ms（提速 {dt_cold / max(dt_hit, 0.001):.0f}x）",
    )

    # 5. 实时推荐场景 2：北大西门天冷歇脚喝热水（严禁误推换电或社区医院）
    payload2 = {
        "city": "北京",
        "address": "北大西门",
        "vehicle_mode": "ebike",
        "query": "天冷找地方歇脚喝热水",
        "weather_alert": True,
        "time_slot": "offpeak",
    }
    code, body, dt2 = http_req("/api/agent/plan", "POST", payload2)
    r2 = json.loads(body) if code == 200 else {}
    clusters2 = r2.get("clusters", [])
    top2_cat = clusters2[0].get("anchor_category") if clusters2 else ""
    top2_name = clusters2[0].get("anchor", {}).get("name", "") if clusters2 else ""
    bad_station = [
        c.get("anchor", {}).get("name", "")
        for c in clusters2
        if c.get("anchor_category") == "station" and any(b in c.get("anchor", {}).get("name", "") for b in STATION_BAD)
    ]
    timings.append(("场景2-北大西门天冷歇脚喝热水(实时)", dt2))
    check(
        "场景2：北大西门冷天歇脚（精准室内歇脚点+零医院家政+不乱推换电）",
        code == 200 and len(clusters2) >= 1 and top2_cat == "station" and not bad_station,
        f"耗时 {dt2:.2f}s | 主推={top2_name} ({top2_cat}) | 过滤误匹配={len(bad_station)}处",
    )

    # 6. 实时推荐场景 3：广安门外朗琴园 -> 太平里 顺路规划（快递员）
    payload3 = {
        "city": "北京",
        "address": "广安门外朗琴园",
        "destination": "太平里",
        "vehicle_mode": "tricycle",
        "query": "顺路找小路好停靠的地方歇脚吃饭",
        "time_slot": "morning",
    }
    code, body, dt3 = http_req("/api/agent/plan", "POST", payload3)
    r3 = json.loads(body) if code == 200 else {}
    clusters3 = r3.get("clusters", [])
    has_dest = bool(r3.get("destination") and clusters3 and clusters3[0].get("route_to_dest"))
    no_zhilu = all("支路" not in str(c.get("road_tier", "")) for c in clusters3)
    enr = clusters3[0].get("enroute_summary") if clusters3 else {}
    timings.append(("场景3-朗琴园->太平里顺路规划(实时)", dt3))
    check(
        "场景3：A->C->B 顺路休整规划（快递员+目的地联算+去支路文案）",
        code == 200 and has_dest and no_zhilu,
        f"耗时 {dt3:.2f}s | 目的地={r3.get('destination', {}).get('name') if r3.get('destination') else '无'} | 仅多绕 {enr.get('added_detour_m')}m (+{enr.get('added_detour_min')}分)",
    )

    # 7. 实时推荐场景 4：建外SOHO 晚高峰（差异化与指定暖心话术）
    payload4 = {
        "city": "北京",
        "address": "建外SOHO",
        "vehicle_mode": "ebike",
        "query": "吃口热饭顺便上个厕所",
        "time_slot": "evening_rush",
    }
    code, body, dt4 = http_req("/api/agent/plan", "POST", payload4)
    r4 = json.loads(body) if code == 200 else {}
    clusters4 = r4.get("clusters", [])
    expected_care = "晚高峰人多车多，请一定小心哦，自己的安全最重要！"
    actual_care = (r4.get("intent") or {}).get("safety_care")
    timings.append(("场景4-建外SOHO晚高峰(实时)", dt4))
    check(
        "场景4：晚高峰差异化推荐与指定暖心提示",
        code == 200
        and actual_care == expected_care
        and len(clusters4) >= 2
        and min(len(c.get("foods", [])) for c in clusters4) >= 3,
        f"耗时 {dt4:.2f}s | 提示='{actual_care}' | 主推={clusters4[0].get('anchor', {}).get('name') if clusters4 else '无'}",
    )

    # 8. 实时推荐场景 5：跨城实测（杭州未来科技城）
    payload5 = {
        "city": "杭州",
        "address": "未来科技城",
        "vehicle_mode": "ebike",
        "query": "找换电和附近快餐",
        "time_slot": "any",
    }
    code, body, dt5 = http_req("/api/agent/plan", "POST", payload5)
    r5 = json.loads(body) if code == 200 else {}
    ori5 = r5.get("origin") or {}
    in_hz = 119.5 < float(ori5.get("lng", 0)) < 120.8 and 29.8 < float(ori5.get("lat", 0)) < 30.6
    timings.append(("场景5-跨城杭州未来科技城(实时)", dt5))
    check(
        "场景5：跨城复用实测（杭州未来科技城）",
        code == 200 and in_hz and len(r5.get("clusters", [])) >= 1,
        f"耗时 {dt5:.2f}s | 坐标=({ori5.get('lng')}, {ori5.get('lat')}) | 推荐数={len(r5.get('clusters', []))}",
    )

    # 9. 全国任意地点驿站选址实时评估（并发版测速）
    code, body, dt6 = http_req("/api/sandbox/analyze", "POST", {"city": "上海", "address": "陆家嘴", "radius_m": 1600})
    r6 = json.loads(body) if code == 200 else {}
    d6 = r6.get("district") or {}
    pois6 = d6.get("pois") or {}
    poi_cnt6 = sum(len(pois6.get(k, [])) for k in ("swap", "toilet", "food", "station", "courier"))
    timings.append(("场景6-上海陆家嘴驿站选址实时评估(并发)", dt6))
    check(
        "场景6：全国任意区域驿站选址与友好餐馆评估（上海陆家嘴）",
        code == 200 and bool(d6.get("center")) and poi_cnt6 >= 15 and len(pois6.get("food", [])) >= 3,
        f"耗时 {dt6:.2f}s | 实采POI={poi_cnt6}个 (换电{len(pois6.get('swap',[]))}/公厕{len(pois6.get('toilet',[]))}/餐饮{len(pois6.get('food',[]))}/驿站{len(pois6.get('station',[]))})",
    )

    # 10. 定位辅助接口（逆地理编码 + IP 兜底）
    code, body, dt7 = http_req("/api/amap/regeo?lng=116.4584&lat=39.9056")
    r7 = json.loads(body) if code == 200 else {}
    check(
        "接口7：高德逆地理编码 GET /api/amap/regeo",
        code == 200 and r7.get("ok") is True and bool(r7.get("address")),
        f"{dt7:.2f}s | {r7.get('city')} {r7.get('address')}",
    )

    code, body, dt8 = http_req("/api/amap/ip")
    check("接口8：高德 IP 定位兜底 GET /api/amap/ip", code == 200 and '"ok"' in body, f"{dt8:.2f}s")

    # 11. Vercel 无服务器路由对齐检查
    vercel_files = [
        "vercel.json",
        "api/config.js",
        "api/agent/plan.js",
        "api/sandbox/analyze.js",
        "api/amap/regeo.js",
        "api/amap/ip.js",
    ]
    missing_v = [f for f in vercel_files if not os.path.exists(os.path.join(ROOT_DIR, f))]
    with open(os.path.join(ROOT_DIR, "api/agent/plan.js"), "r", encoding="utf-8") as f:
        plan_js = f.read()
    js_aligned = (
        expected_care in plan_js
        and "feels_like" in plan_js
        and "route_to_dest" in plan_js
        and "anchor_category" in plan_js
    )
    check("Vercel 云端无服务器 API 对齐校验", not missing_v and js_aligned, f"缺失={missing_v}, 核心特性同步={js_aligned}")

    print("\n" + "-" * 68)
    print("  响应耗时汇总（含跨洲网络到高德 API 实测）：")
    for label, sec in timings:
        print(f"    • {label}: {sec:.2f}s")
    print("-" * 68)

    if failures:
        print(f"\n❌ 测试未全部通过（共 {len(failures)} 项失败）：")
        for f in failures:
            print(f"   - {f}")
        sys.exit(1)
    else:
        print("\n✅ 全部 18 项端到端测试、文案洁净度与安全核验 100% 通过！")


if __name__ == "__main__":
    main()
