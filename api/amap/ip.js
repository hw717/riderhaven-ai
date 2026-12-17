function extractClientIpv4(req) {
  // Vercel 云端函数运行在境外机房，必须从代理头提取用户真实 IPv4 传给高德 IP 定位，否则高德只能拿到机房 IP 导致定位失败
  const raw = String(req.headers?.["x-forwarded-for"] || req.headers?.["x-real-ip"] || "");
  for (const part of raw.split(",")) {
    const ip = part.trim().replace(/^::ffff:/, "");
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) {
      return ip;
    }
  }
  return "";
}

export default async function handler(req, res) {
  const apiKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const clientIp = extractClientIpv4(req);
  const t0 = Date.now();
  res.setHeader("Cache-Control", "no-store");
  try {
    const params = { key: apiKey };
    if (clientIp) params.ip = clientIp;
    const qs = new URLSearchParams(params).toString();
    const resp = await fetch(`https://restapi.amap.com/v3/ip?${qs}`);
    const data = await resp.json();
    if (data.status === "1" && data.city && !Array.isArray(data.city)) {
      let lng = 116.397428;
      let lat = 39.90923;
      const rect = String(data.rectangle || "");
      if (rect.includes(";")) {
        const [p1, p2] = rect.split(";");
        const [x1, y1] = p1.split(",").map(Number);
        const [x2, y2] = p2.split(",").map(Number);
        if (Number.isFinite(x1) && Number.isFinite(x2)) {
          lng = Number(((x1 + x2) / 2).toFixed(6));
          lat = Number(((y1 + y2) / 2).toFixed(6));
        }
      }
      return res.status(200).json({
        ok: true,
        city: String(data.city).replace("市", ""),
        adcode: String(data.adcode || "110000"),
        address: String(data.city),
        lng,
        lat,
        trace_logs: [{ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint: "/v3/ip", note: "高德IP定位兜底", params: {}, http_status: resp.status, ok: true, returned_items: 1, latency_ms: Date.now() - t0 }],
      });
    }
  } catch (_) {}
  res.status(200).json({ ok: false, error: "IP定位不可用" });
}
