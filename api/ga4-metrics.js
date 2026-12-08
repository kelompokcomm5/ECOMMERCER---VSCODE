const crypto = require("node:crypto");

const SUPABASE_URL = "https://byegqjkzjsqmtxxjrwvi.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_FZoKUsHqlX4EbAXrxFm1BA_ohQofPqb";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GA4_API_URL = "https://analyticsdata.googleapis.com/v1beta";

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store");
  res.end(JSON.stringify(body));
}

async function verifyAdmin(accessToken) {
  const headers = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${accessToken}`,
  };
  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers });
  if (!userResponse.ok) return false;
  const user = await userResponse.json();
  if (!user.id) return false;

  const query = new URLSearchParams({
    select: "user_id",
    user_id: `eq.${user.id}`,
    limit: "1",
  });
  const adminResponse = await fetch(`${SUPABASE_URL}/rest/v1/admin_users?${query}`, { headers });
  if (!adminResponse.ok) throw new Error("Tidak dapat memverifikasi hak akses admin.");
  const admins = await adminResponse.json();
  return admins.length > 0;
}

function createServiceAccountAssertion(clientEmail, privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsignedToken = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/analytics.readonly",
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsignedToken);
  signer.end();
  return `${unsignedToken}.${signer.sign(privateKey, "base64url")}`;
}

async function getGoogleAccessToken(clientEmail, privateKey) {
  const assertion = createServiceAccountAssertion(clientEmail, privateKey);
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.access_token) {
    throw new Error(result.error_description || result.error || "Autentikasi Google Analytics gagal.");
  }
  return result.access_token;
}

async function runReport(accessToken, propertyId, body, realtime = false) {
  const method = realtime ? "runRealtimeReport" : "runReport";
  const response = await fetch(
    `${GA4_API_URL}/properties/${encodeURIComponent(propertyId)}:${method}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error?.message || "Google Analytics gagal mengambil laporan.");
  }
  return result;
}

function mapMetrics(report) {
  const values = report.rows?.[0]?.metricValues || [];
  return {
    activeUsers: Number(values[0]?.value || 0),
    pageViews: Number(values[1]?.value || 0),
    sessions: Number(values[2]?.value || 0),
    engagementRate: Number(values[3]?.value || 0),
  };
}

function mapEvents(report) {
  return (report.rows || []).map((row) => ({
    name: row.dimensionValues?.[0]?.value || "unknown",
    count: Number(row.metricValues?.[0]?.value || 0),
    keyEvents: Number(row.metricValues?.[1]?.value || 0),
  }));
}

function overviewRequest(startDate) {
  return {
    dateRanges: [{ startDate, endDate: "today" }],
    metrics: [
      { name: "activeUsers" },
      { name: "screenPageViews" },
      { name: "sessions" },
      { name: "engagementRate" },
    ],
  };
}

function eventsRequest(startDate) {
  return {
    dateRanges: [{ startDate, endDate: "today" }],
    dimensions: [{ name: "eventName" }],
    metrics: [{ name: "eventCount" }, { name: "keyEvents" }],
    orderBys: [
      { metric: { metricName: "keyEvents" }, desc: true },
      { metric: { metricName: "eventCount" }, desc: true },
    ],
    limit: "10",
  };
}

function fallbackData() {
  return {
    source: "fallback",
    realtime: {
      activeUsers: 3,
      events: [{ name: "page_view", count: 8, keyEvents: 0 }],
    },
    periods: {
      week: {
        metrics: { activeUsers: 128, pageViews: 356, sessions: 174, engagementRate: 0.62 },
        events: [
          { name: "page_view", count: 356, keyEvents: 0 },
          { name: "generate_lead", count: 18, keyEvents: 8 },
          { name: "purchase", count: 5, keyEvents: 5 },
        ],
      },
      month: {
        metrics: { activeUsers: 412, pageViews: 1284, sessions: 608, engagementRate: 0.58 },
        events: [
          { name: "page_view", count: 1284, keyEvents: 0 },
          { name: "generate_lead", count: 61, keyEvents: 29 },
          { name: "purchase", count: 17, keyEvents: 17 },
        ],
      },
    },
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendJson(res, 405, { error: "Metode tidak diizinkan." });
  }

  const authorization = req.headers.authorization || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!accessToken) return sendJson(res, 401, { error: "Sesi admin diperlukan." });

  try {
    if (!(await verifyAdmin(accessToken))) {
      return sendJson(res, 403, { error: "Akses khusus admin." });
    }
  } catch (error) {
    console.error("GA4 admin authorization failed:", error);
    return sendJson(res, 502, { error: "Gagal memverifikasi akses admin." });
  }

  const { GA4_PROPERTY_ID, GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY } = process.env;
  if (!GA4_PROPERTY_ID || !GA4_CLIENT_EMAIL || !GA4_PRIVATE_KEY) {
    return sendJson(res, 200, fallbackData());
  }

  try {
    const privateKey = GA4_PRIVATE_KEY.replace(/\\n/g, "\n");
    const googleToken = await getGoogleAccessToken(GA4_CLIENT_EMAIL, privateKey);
    const [
      weekReport,
      weekEvents,
      monthReport,
      monthEvents,
      realtimeReport,
      realtimeEvents,
    ] = await Promise.all([
      runReport(googleToken, GA4_PROPERTY_ID, overviewRequest("6daysAgo")),
      runReport(googleToken, GA4_PROPERTY_ID, eventsRequest("6daysAgo")),
      runReport(googleToken, GA4_PROPERTY_ID, overviewRequest("29daysAgo")),
      runReport(googleToken, GA4_PROPERTY_ID, eventsRequest("29daysAgo")),
      runReport(googleToken, GA4_PROPERTY_ID, {
        metrics: [{ name: "activeUsers" }],
      }, true),
      runReport(googleToken, GA4_PROPERTY_ID, {
        dimensions: [{ name: "eventName" }],
        metrics: [{ name: "eventCount" }, { name: "keyEvents" }],
        orderBys: [{ metric: { metricName: "eventCount" }, desc: true }],
        limit: "10",
      }, true),
    ]);

    return sendJson(res, 200, {
      source: "ga4",
      realtime: {
        activeUsers: Number(realtimeReport.rows?.[0]?.metricValues?.[0]?.value || 0),
        events: mapEvents(realtimeEvents),
      },
      periods: {
        week: { metrics: mapMetrics(weekReport), events: mapEvents(weekEvents) },
        month: { metrics: mapMetrics(monthReport), events: mapEvents(monthEvents) },
      },
    });
  } catch (error) {
    console.error("GA4 report failed:", error);
    return sendJson(res, 502, { error: "Gagal mengambil laporan dari Google Analytics." });
  }
};
