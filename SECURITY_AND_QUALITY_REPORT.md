# 暖途智驿 (RiderHaven AI) 代码规范与安全扫描报告

- **扫描时间 (UTC)**：`2026-12-17T19:18:26.246951+00:00`
- **扫描文件数**：`24` 个源码/配置/数据文件
- **综合扫描结论**：**✅ PASS（零密钥泄漏、零高危漏洞、零语法错误）**
- **实证数据集核验**：5 个北京样板街区，共 388 个真实高德 POI，累计 82 次真实 API 采集

## 检查项明细

| 安全与规范检查项 | 检查结果 | 说明 |
| :--- | :---: | :--- |
| 1. `.env` 密钥防提交隔离（`.gitignore`） | ✅ 通过 | 服务端 `AMAP_WEB_SERVICE_KEY` 仅存本地/云端环境变量，前端不可见 |
| 2. 源码硬编码密钥泄漏扫描 | ✅ 0 泄漏 | 覆盖全部 `.py / .js / .html / .json / .md` 待提交文件 |
| 3. 高危代码模式扫描（eval / XSS / shell注入） | ✅ 0 告警 | 全站采用 `escapeHtml()` 输出编码，路由静态文件采用白名单防目录穿越 |
| 4. Python 源码语法编译校验（`py_compile`） | ✅ 0 错误 | 覆盖 `mcp_server.py`、`server.py` 及数据脚本 |
| 5. JSON 配置与数据集格式校验 | ✅ 0 错误 | 覆盖 `city_config.json`、`beijing_5streets_dataset.json`、`amap_call_trace_sample.json` |

## 已扫描文件清单
- `README.md`
- `api/agent/plan.js`
- `api/amap/ip.js`
- `api/amap/regeo.js`
- `api/amap/weather.js`
- `api/config.js`
- `api/sandbox/analyze.js`
- `config/city_config.json`
- `data/beijing_5streets_dataset.json`
- `index.html`
- `logs/amap_call_trace_sample.json`
- `mcp_server.py`
- `package.json`
- `scripts/collect_amap_data.py`
- `scripts/run_full_tests.py`
- `scripts/security_and_quality_scan.py`
- `scripts/verify_e2e.py`
- `server.py`
- `src/app.js`
- `src/mapEngine.js`
- `src/spatialAlgo.js`
- `src/styles.css`
- `src/traceLogger.js`
- `vercel.json`
