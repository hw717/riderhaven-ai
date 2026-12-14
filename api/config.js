export default function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const serverKey = process.env.AMAP_WEB_SERVICE_KEY || "";
  const masked = serverKey.length >= 8 ? `${serverKey.slice(0, 4)}****${serverKey.slice(-4)}` : "****";
  res.status(200).json({
    jsApiKey: process.env.AMAP_JS_API_KEY || "",
    securityJsCode: process.env.AMAP_JS_SECURITY_CODE || "",
    hasServerKey: Boolean(serverKey),
    maskedServerKey: masked,
    mode: "vercel_serverless_gateway",
  });
}
