# 暖途智驿 | 给外卖员和快递员的智能补给推荐指南

> **2026 高德空间智能开发者大赛（“探图者计划” V2 图师 · 形式 B）参赛作品**  
> **在线体验地址（公网 HTTPS · 实时高德 API）**：https://riderhaven-ai.vercel.app  
> 面向**外卖员**与**快递员**的顺路一站式补给助手，以及面向街镇与运营方的**驿站选址规划与友好餐馆评估平台**。

---

## 一、 产品定位与核心功能

本项目聚焦**“让奔波在城市里的人体面地停下来”**，依托**高德千舆平台、高德 MCP / Web 服务 API 与高德地图 JS API 2.0**，打通一线劳动者日常补给与城市公共设施规划的双端闭环：

1. **顺路补给（全国任意地点实时求解）**
   - 支持 **📍 使用当前位置**（浏览器定位 + 高德逆地理编码 + IP 兜底）、**选填下一站目的地（A → C → B 顺路绕行最小化）**，以及按当前时间自动匹配或自由切换时段（早间 / 午高峰 / 午后错峰 / 晚高峰 / 晚间夜宵 / 不限时段），每个时段均配有人文关怀与安全提示。
   - **需求自适应主停靠点**：明确缺电换电时优先换电点；天冷/雨雪或明确想歇脚喝热水时优先工会驿站、银行劳动者港湾、链家暖新站点及 24h 便利店，并严格过滤四轮汽车充电桩及社区医院、派出所、家政等非休憩点。
   - **200m 步行圈一站式补给**：每个推荐点均联动展示换电/充电、公共厕所、歇脚驿站与周边 ≥3 家实惠快餐（公开说明有骑手专属优惠的连锁门店高亮标注），并基于高德真实骑行路径规划输出省路、省时与省电减碳测算，一键跳转高德地图导航。
   - **真实气象联动**：展示实时天气、气温、风向风力及按风寒/Steadman 公式计算的**体感温度**。
2. **驿站选址规划（北京 5 大试点街区 + 全国任意区域实时评估）**
   - 无缝衔接 V1 高德千舆北京街道餐饮分析成果，覆盖 **朝阳·建外街道、海淀·中关村街道、东城·北新桥街道、西城·广安门外街道、昌平·北七家镇**（共 418 个经清洗的高德实采 POI），同时支持输入全国任意城市与商圈实时采集评估。
   - 提供存量驿站反空置体检（**没啥人去的驿站 / 需要改善的驿站 / 好用的驿站**）、按真实骑行路网求解的动态新增选址模拟器，以及可直观感知的绿色减碳换算（相当于多种植树木棵数与节省满电次数）。
3. **友好餐馆与评估**
   - 对比 5 大试点街区设施密度与「分开跑三处 vs 200m 步行圈一站式」真实骑行耗时，并支持输入全国任意地点实时筛选位于驿站盲区的平价错峰友好餐馆。

---

## 二、 目录结构

```text
riderhaven-ai/
├── index.html                          # 温暖低饱和度响应式 Web 应用入口
├── server.py                           # 零第三方依赖 Python 3 本地服务与高德安全代理网关
├── mcp_server.py                       # 标准 MCP (JSON-RPC 2.0 STDIO/HTTP) 高德空间智能工具服务
├── vercel.json                         # Vercel 一键公网 HTTPS 部署与路由配置
├── api/                                # Vercel 无服务器公网 API（与本地网关 100% 口径对齐）
│   ├── config.js                       # 前端 JS API 安全配置下发（不外泄服务端 Key）
│   ├── agent/plan.js                   # 全国实时顺路补给与 A->C->B 规划接口
│   ├── sandbox/analyze.js              # 全国任意区域驿站选址与友好餐馆实时采集评估接口
│   └── amap/
│       ├── regeo.js                    # 高德逆地理编码接口
│       └── ip.js                       # 高德 IP 定位兜底接口
├── config/
│   └── city_config.json                # 跨城市迁移配置表（北京 5 街区 V1 千舆底盘 + 上海/杭州模板）
├── data/
│   └── beijing_5streets_dataset.json   # 81 次高德真实 API 采集并清洗后的 418 个北京真实 POI 数据集
├── logs/
│   └── amap_call_trace_sample.json     # 高德开放平台真实脱敏调用追踪日志样本
├── scripts/
│   ├── collect_amap_data.py            # 高德开放平台真实数据批量采集脚本（零 pip 依赖）
│   ├── run_full_tests.py               # 18 项端到端自动化测试与缓存提速基准脚本
│   └── security_and_quality_scan.py    # 密钥防泄漏、高危漏洞与语法静态扫描脚本
├── src/
│   ├── app.js                          # 顺路补给、选址规划与 ECharts 看板主控制器
│   ├── mapEngine.js                    # 高德地图 JS API 2.0 渲染引擎（200m 步行圈 / 双段路线）
│   ├── spatialAlgo.js                  # 需求网格、驿站反空置体检、MCLP 动态选址与友好餐馆引擎
│   ├── traceLogger.js                  # 高德接口调用记录追踪与 XSS 安全转义工具
│   └── styles.css                      # 温暖低饱和度陶土/燕麦色系响应式样式表
├── SECURITY_AND_QUALITY_REPORT.md      # 自动化代码规范与安全扫描报告
└── .env.example                        # 环境变量配置模板（真实密钥仅存本地/云端环境变量，不入库）
```

---

## 三、 本地一键运行（零第三方依赖）

只需 **Python 3.8+**，无需安装任何 `pip` 或 `npm` 包：

```bash
# 1. 复制环境变量模板并填入你的高德开放平台 Key
cp .env.example .env

# 2. 启动本地 Web 应用与高德 MCP/API 安全代理服务
python server.py
```

启动后浏览器访问：`http://127.0.0.1:8765`

```bash
# 运行 18 项全链路自动化测试与响应耗时基准
python scripts/run_full_tests.py

# 运行密钥防泄漏与代码质量静态扫描
python scripts/security_and_quality_scan.py
```

### 作为标准 MCP Server 接入大模型客户端（Claude Desktop / Cursor / Trae）

```json
{
  "mcpServers": {
    "riderhaven-amap": {
      "command": "python",
      "args": ["mcp_server.py"],
      "env": {
        "AMAP_WEB_SERVICE_KEY": "your_amap_web_service_key_here"
      }
    }
  }
}
```

---

## 四、 一键部署公开在线网页（Vercel HTTPS）

1. 登录 [Vercel](https://vercel.com/) 并点击 **Add New → Project**，导入本 GitHub 仓库（框架保持 `Other`、无需填写 Build Command）。
2. 在 **Environment Variables** 中添加以下 3 项高德环境变量（服务端 Key 严格留在云端，前端代码零泄露）：
   - `AMAP_WEB_SERVICE_KEY`（高德开放平台 · Web 服务 Key）
   - `AMAP_JS_API_KEY`（高德开放平台 · Web 端 JS API Key）
   - `AMAP_JS_SECURITY_CODE`（高德开放平台 · Web 端安全密钥 `jscode`）
3. （可选提速）在项目 `Settings → Functions → Function Region` 选择 **Hong Kong (`hkg1`)** 或 **Singapore (`sin1`)**，大幅降低与高德国内 API 的网络往返耗时。
4. 点击 **Deploy**，约 30 秒即可获得可直接点开体验的公网 HTTPS 链接。

---

## 五、 高德开放平台能力调用清单

| 能力类别 | 接口 / 模块 | 核心业务用途 |
| :--- | :--- | :--- |
| 高德千舆平台 | V1 北京 20 街道餐饮结构与客流画像 | 构建北京 5 大试点街区宏观空间底盘、职住比与昼夜潮汐基线 |
| 高德 MCP 协议封装 | `mcp_server.py`（JSON-RPC 2.0，4 个工具） | 将自然语言需求结构化路由至高德地标检索、周边设施、选址评估与骑行规划 |
| Web 服务 API | `/v3/place/around`、`/v3/place/text`、`/v3/geocode/geo` | 全国任意地点实时检索换电、公厕、室内歇脚驿站、实惠快餐与快递网点 |
| Web 服务 API | `/v3/geocode/regeo`、`/v3/ip` | 支撑「使用当前位置」一键反查当前街区与城市坐标 |
| Web 服务 API | `/v4/direction/bicycling` | 计算真实骑行路网距离与耗时，支撑 A→C→B 顺路规划及驿站反空置体检 |
| Web 服务 API | `/v3/weather/weatherInfo` | 获取实时天气、气温与风力，推算体感温度并联动室内歇脚推荐 |
| 前端地图 SDK | 高德地图 JS API 2.0（矢量图层、200m 步行圈、导航唤起） | 可视化展示补给点、双段顺路骑行路线、驿站体检光环与一键高德导航 |
