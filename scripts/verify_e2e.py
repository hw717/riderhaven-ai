#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""端到端自动化验证：启动本地 server.py 线程并验证静态页、安全配置、MCP JSON-RPC 与跨城市实时规划。"""

import json
import os
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT_DIR)

from mcp_server import load_env
from server import RiderHavenHandler


def http_req(url, method="GET", payload=None):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status, resp.read().decode("utf-8")


def clean_and_verify_dataset():
    p = os.path.join(ROOT_DIR, "data", "beijing_5streets_dataset.json")
    bad = ["汽车充电", "特斯拉", "蔚来", "小鹏", "理想超充", "极氪", "超级充电", "特来电", "星星充电", "国家电网充电", "中国石化"]
    with open(p, "r", encoding="utf-8") as f:
        ds = json.load(f)
    removed = 0
    counts = []
    for dist in ds.get("districts", []):
        orig = dist.get("pois", {}).get("swap", [])
        clean = [item for item in orig if not any(b in item.get("name", "") for b in bad)]
        removed += len(orig) - len(clean)
        dist["pois"]["swap"] = clean
        counts.append((dist["name"], len(clean)))
    if removed > 0:
        with open(p, "w", encoding="utf-8") as f:
            json.dump(ds, f, ensure_ascii=False, indent=2)
    print(f"[PASS] 两轮换电数据集纯净度校验完成（剔除四轮汽车充电干扰项 {removed} 个），剩余各街道换电/充电点：{counts}")


def main():
    clean_and_verify_dataset()
    env = load_env()
    server_secret = env.get("AMAP_WEB_SERVICE_KEY", "")
    port = 18765
    httpd = ThreadingHTTPServer(("127.0.0.1", port), RiderHavenHandler)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    time.sleep(0.3)

    base = f"http://127.0.0.1:{port}"
    try:
        st, html = http_req(f"{base}/")
        assert st == 200 and "暖途智驿" in html, "首页加载失败"
        print("[PASS] GET / 返回完整 HTML")

        st, cfg_raw = http_req(f"{base}/api/config")
        cfg = json.loads(cfg_raw)
        assert st == 200 and cfg.get("jsApiKey") and cfg.get("hasServerKey"), "配置接口异常"
        if server_secret:
            assert server_secret not in cfg_raw, "严禁前端泄露服务端 Key！"
        print("[PASS] GET /api/config 返回安全前端配置（服务端 Key 零泄露）")

        st, mcp_raw = http_req(
            f"{base}/api/mcp",
            method="POST",
            payload={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        )
        mcp = json.loads(mcp_raw)
        tools = mcp.get("result", {}).get("tools", [])
        assert st == 200 and len(tools) == 3, "MCP tools/list 异常"
        print(f"[PASS] POST /api/mcp tools/list 返回 {len(tools)} 个标准 MCP 工具")

        st, plan_raw = http_req(
            f"{base}/api/agent/plan",
            method="POST",
            payload={
                "city": "杭州",
                "address": "杭州未来科技城",
                "query": "我在杭州未来科技城跑午高峰外卖，找5分钟内顺路换电、公厕和快餐",
                "vehicle_mode": "ebike",
                "time_slot": "offpeak",
            },
        )
        plan = json.loads(plan_raw)
        assert st == 200 and plan.get("ok") and len(plan.get("clusters", [])) >= 1, "跨城实时规划失败"
        top = plan["clusters"][0]
        print(
            f"[PASS] POST /api/agent/plan 跨城实测成功（杭州未来科技城）-> "
            f"Top1: {top['anchor']['name']} ({top['score']}分), "
            f"真实骑行 {top['route']['ride_distance_m']}m / {top['route']['ride_duration_min']}min, "
            f"调用日志 {len(plan['trace_logs'])} 条"
        )
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    main()
