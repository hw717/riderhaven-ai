#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
暖途智驿 (RiderHaven AI) - 本地 Web 应用与高德 MCP/API 安全代理网关
零外部依赖：仅使用 Python 3 标准库 http.server + mcp_server。
启动方式：python server.py （默认监听 http://127.0.0.1:8765）
"""

import json
import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from mcp_server import (
    ROOT_DIR,
    handle_mcp_jsonrpc,
    load_env,
    mask_key,
    tool_analyze_custom_area,
    tool_bicycling,
    tool_find_supply_clusters,
    tool_geocode,
    tool_ip_locate,
    tool_regeo,
    tool_weather,
)

ENV = load_env()
AMAP_WEB_SERVICE_KEY = ENV.get("AMAP_WEB_SERVICE_KEY", "")
AMAP_JS_API_KEY = ENV.get("AMAP_JS_API_KEY", "")
AMAP_JS_SECURITY_CODE = ENV.get("AMAP_JS_SECURITY_CODE", "")
PORT = int(ENV.get("PORT", "8765"))

STATIC_ALLOW_PREFIXES = ("/index.html", "/src/", "/data/", "/config/", "/logs/", "/assets/")


class RiderHavenHandler(BaseHTTPRequestHandler):
    server_version = "RiderHavenAI/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write(f"[RiderHaven] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > 262144:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            return self._send_json(
                200,
                {
                    "status": "ok",
                    "service": "RiderHaven AI",
                    "amap_service_key_ready": bool(AMAP_WEB_SERVICE_KEY),
                    "amap_service_key_masked": mask_key(AMAP_WEB_SERVICE_KEY),
                    "amap_js_key_ready": bool(AMAP_JS_API_KEY),
                },
            )

        if path == "/api/config":
            # 仅向前端下发 JS API 前端展示凭证，服务端 Web Service Key 严格保留在服务端不外泄
            return self._send_json(
                200,
                {
                    "jsApiKey": AMAP_JS_API_KEY,
                    "securityJsCode": AMAP_JS_SECURITY_CODE,
                    "hasServerKey": bool(AMAP_WEB_SERVICE_KEY),
                    "maskedServerKey": mask_key(AMAP_WEB_SERVICE_KEY),
                    "mode": "local_python_gateway",
                },
            )

        if path == "/api/amap/weather":
            qs = parse_qs(parsed.query)
            adcode = (qs.get("adcode") or [""])[0].strip()
            city = (qs.get("city") or [""])[0].strip()
            address = (qs.get("address") or [""])[0].strip()
            lng_raw = (qs.get("lng") or [""])[0].strip()
            lat_raw = (qs.get("lat") or [""])[0].strip()
            traces = []
            # 支持按 adcode / 经纬度 / 城市与地址三种方式实时解析归属区县再查高德天气
            if not adcode and lng_raw and lat_raw:
                try:
                    rev = tool_regeo(float(lng_raw), float(lat_raw), AMAP_WEB_SERVICE_KEY, traces)
                    if rev.get("ok"):
                        adcode = str(rev.get("adcode") or "")
                except ValueError:
                    pass
            if not adcode and (address or city):
                geo = tool_geocode(address or city, city, AMAP_WEB_SERVICE_KEY, traces)
                if geo:
                    adcode = str(geo.get("adcode") or "")
                    if not adcode and geo.get("lng") is not None and geo.get("lat") is not None:
                        rev = tool_regeo(geo["lng"], geo["lat"], AMAP_WEB_SERVICE_KEY, traces)
                        if rev.get("ok"):
                            adcode = str(rev.get("adcode") or "")
            w = tool_weather(adcode or "110000", AMAP_WEB_SERVICE_KEY, traces)
            return self._send_json(200, {"ok": w.get("source") == "amap_live", "weather": w, "trace_logs": traces})

        if path == "/api/amap/regeo":
            qs = parse_qs(parsed.query)
            try:
                lng = float((qs.get("lng") or [""])[0])
                lat = float((qs.get("lat") or [""])[0])
            except ValueError:
                return self._send_json(400, {"ok": False, "error": "Invalid lng/lat"})
            traces = []
            info = tool_regeo(lng, lat, AMAP_WEB_SERVICE_KEY, traces)
            info["trace_logs"] = traces
            return self._send_json(200, info)

        if path == "/api/amap/ip":
            traces = []
            info = tool_ip_locate(AMAP_WEB_SERVICE_KEY, traces)
            info["trace_logs"] = traces
            return self._send_json(200, info)

        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return

        # 静态资源服务（严格白名单目录防止目录穿越）
        if path == "/" or path == "":
            path = "/index.html"

        if not any(path == p or path.startswith(p) for p in STATIC_ALLOW_PREFIXES):
            return self._send_json(403, {"error": "Forbidden path"})

        rel_path = os.path.normpath(path.lstrip("/"))
        if rel_path.startswith("..") or os.path.isabs(rel_path):
            return self._send_json(403, {"error": "Invalid path"})

        abs_path = os.path.join(ROOT_DIR, rel_path)
        if not os.path.isfile(abs_path):
            return self._send_json(404, {"error": "Not found"})

        ctype, _ = mimetypes.guess_type(abs_path)
        if abs_path.endswith(".js"):
            ctype = "application/javascript; charset=utf-8"
        elif abs_path.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif abs_path.endswith(".json"):
            ctype = "application/json; charset=utf-8"
        elif abs_path.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        else:
            ctype = ctype or "application/octet-stream"

        with open(abs_path, "rb") as f:
            content = f.read()

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except Exception:
            return self._send_json(400, {"ok": False, "error": "Invalid JSON body"})

        if path == "/api/agent/plan":
            result = tool_find_supply_clusters(body, AMAP_WEB_SERVICE_KEY)
            return self._send_json(200, result)

        if path == "/api/sandbox/analyze":
            result = tool_analyze_custom_area(body, AMAP_WEB_SERVICE_KEY)
            return self._send_json(200, result)

        if path == "/api/amap/bicycling":
            traces = []
            try:
                route = tool_bicycling(
                    float(body["origin_lng"]),
                    float(body["origin_lat"]),
                    float(body["dest_lng"]),
                    float(body["dest_lat"]),
                    AMAP_WEB_SERVICE_KEY,
                    traces,
                    note=str(body.get("note") or "实时骑行路径测算"),
                )
                return self._send_json(200, {"ok": True, "route": route, "trace_logs": traces})
            except Exception as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})

        if path == "/api/mcp":
            resp = handle_mcp_jsonrpc(body, AMAP_WEB_SERVICE_KEY)
            return self._send_json(200, resp)

        return self._send_json(404, {"error": "Unknown API endpoint"})


def main():
    host = "127.0.0.1"
    httpd = ThreadingHTTPServer((host, PORT), RiderHavenHandler)
    print(f"============================================================")
    print(f"  暖途智驿 (RiderHaven AI) 本地服务已启动")
    print(f"  访问地址：http://{host}:{PORT}")
    print(f"  高德 Web 服务 Key 状态：{'已就绪 (' + mask_key(AMAP_WEB_SERVICE_KEY) + ')' if AMAP_WEB_SERVICE_KEY else '未配置'}")
    print(f"  高德 JS API Key 状态：{'已就绪' if AMAP_JS_API_KEY else '未配置'}")
    print(f"  MCP HTTP JSON-RPC 端点：POST http://{host}:{PORT}/api/mcp")
    print(f"============================================================")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
        httpd.server_close()


if __name__ == "__main__":
    main()
