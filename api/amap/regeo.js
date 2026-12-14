export default async function handler(req, res) {
  const apiKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const { lng, lat } = req.query || {};
  if (!lng || !lat) return res.status(400).json({ ok: false, error: "Invalid lng/lat" });
  const t0 = Date.now();
  try {
    const qs = new URLSearchParams({ key: apiKey, location: `${Number(lng).toFixed(6)},${Number(lat).toFixed(6)}`, extensions: "base" }).toString();
    const resp = await fetch(`https://restapi.amap.com/v3/geocode/regeo?${qs}`);
    const data = await resp.json();
    if (data.status === "1" && data.regeocode) {
      const comp = data.regeocode.addressComponent || {};
      const cityRaw = Array.isArray(comp.city) || !comp.city ? comp.province || "北京市" : comp.city;
      const street = comp.streetNumber?.street || comp.township || "";
      const shortAddr = `${comp.district || ""}${street}`.trim() || data.regeocode.formatted_address || "当前位置";
      return res.status(200).json({
        ok: true,
        lng: Number(Number(lng).toFixed(6)),
        lat: Number(Number(lat).toFixed(6)),
        city: String(cityRaw).replace("市", ""),
        adcode: String(comp.adcode || "110000"),
        address: shortAddr,
        trace_logs: [{ timestamp: new Date().toISOString(), tool: "amap_vercel_bridge", endpoint: "/v3/geocode/regeo", note: "逆地理编码解析当前位置", params: { location: `${lng},${lat}` }, http_status: resp.status, ok: true, returned_items: 1, latency_ms: Date.now() - t0 }],
      });
    }
  } catch (_) {}
  res.status(200).json({ ok: false, error: "逆地理编码失败" });
}
