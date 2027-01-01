const SUPABASE_URL = "https://vjennaakdmwsmlrucioj.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_56O88QGote3kxcViNCMMdg_AqZnxKmz";

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 5;
const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000;
const SCHEDULED_RUNS_PER_DAY = 1; // Daily scheduled run (9 AM EST)
const EXTRA_SAFETY_BUFFER = 10;

const userCheckBuckets = new Map();
let cachedQuotaStatus = null;
let cachedQuotaAt = 0;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function checkRateLimit(userId) {
  const now = Date.now();
  const timestamps = (userCheckBuckets.get(userId) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    userCheckBuckets.set(userId, timestamps);
    return false;
  }
  timestamps.push(now);
  userCheckBuckets.set(userId, timestamps);
  return true;
}

function splitCodes(val) {
  const raw = Array.isArray(val) ? val.join(",") : String(val || "");
  return raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
}

function normalizeAirlines(val) {
  if (!val) return "";
  const raw = Array.isArray(val) ? val.join(",") : String(val);
  const tokens = [];
  for (const part of raw.split(",")) {
    const code = part.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "");
    if (["STAR_ALLIANCE", "ONEWORLD", "SKYTEAM"].includes(code) || (code.length >= 2 && code.length <= 3)) {
      if (!tokens.includes(code)) tokens.push(code);
    }
  }
  return tokens.sort().join(",");
}

function isRouteExpired(route, todayIso) {
  if (Array.isArray(route.legs) && route.legs.length > 0) {
    const dates = route.legs.map((l) => String((l && l.depart_date) || "").trim()).filter(Boolean);
    return dates.length > 0 && dates.every((d) => d < todayIso);
  }
  const endDate = String(route.depart_date_end || route.depart_date || "").trim();
  return Boolean(endDate) && endDate < todayIso;
}

function estimateCallsPerRouteRun(route) {
  if (Array.isArray(route.legs) && route.legs.length > 0) return 1;
  const origs = Math.max(1, splitCodes(route.origin).length);
  const dests = Math.max(1, splitCodes(route.destination).length);
  const durMultiplier =
    route.depart_date_end && Number(route.trip_days) > 0 && Number(route.trip_days_max) > Number(route.trip_days)
      ? 2
      : 1;
  return origs * dests * durMultiplier;
}

export function evaluateInstantQuota({
  totalSearchesLeft,
  activeCallsPerRun,
  now = new Date(),
  minReserveOverride = 0,
}) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const daysLeftInMonth = Math.max(1, lastDayOfMonth - now.getUTCDate() + 1);
  // Keep at least a 3-day cushion even right before month rollover
  const effectiveDays = Math.max(3, daysLeftInMonth);
  const callsPerRun = Math.max(3, Number(activeCallsPerRun) || 0);
  const calculatedReserve = callsPerRun * SCHEDULED_RUNS_PER_DAY * effectiveDays + EXTRA_SAFETY_BUFFER;
  const reservedForScheduled = Math.max(calculatedReserve, Number(minReserveOverride) || 0);
  const remaining = Math.max(0, Math.floor(Number(totalSearchesLeft) || 0));
  const allowed = remaining > reservedForScheduled;

  return {
    allowed,
    total_searches_left: remaining,
    reserved_for_scheduled: reservedForScheduled,
    days_remaining: effectiveDays,
    reason: allowed
      ? ""
      : `Automatic daily checks are still running! Instant on-demand checks are temporarily unavailable to reserve quota (${remaining} left, ${reservedForScheduled} reserved for scheduled tracking).`,
  };
}

async function verifyUser(request) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return { error: "Sign in to Fare Scout to use instant price checks.", status: 401 };
  }
  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: authHeader },
    });
    if (!userRes.ok) return { error: "Session expired. Please sign in again.", status: 401 };
    const userData = await userRes.json();
    const userId = String((userData && userData.id) || "");
    if (!userId) return { error: "Invalid user session.", status: 401 };
    return { userId, authHeader };
  } catch {
    return { error: "Could not verify user session.", status: 502 };
  }
}

async function countActiveScheduledCallsPerRun(env, authHeader) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const serviceKey = env && env.SUPABASE_SERVICE_ROLE_KEY ? String(env.SUPABASE_SERVICE_ROLE_KEY).trim() : "";
  try {
    const headers = serviceKey
      ? {
          apikey: serviceKey,
          ...(serviceKey.startsWith("sb_") ? {} : { Authorization: `Bearer ${serviceKey}` }),
        }
      : { apikey: SUPABASE_ANON_KEY, Authorization: authHeader };

    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/routes?select=origin,destination,depart_date,depart_date_end,trip_days,trip_days_max,legs,is_paused`,
      { headers }
    );
    if (!res.ok) return 5;
    const rows = await res.json();
    if (!Array.isArray(rows)) return 5;
    let total = 0;
    for (const r of rows) {
      if (!r || r.is_paused || isRouteExpired(r, todayIso)) continue;
      total += estimateCallsPerRouteRun(r);
    }
    // If querying with user JWT (RLS scoped to 1 user), keep a conservative floor of 5 routes
    return serviceKey ? Math.max(1, total) : Math.max(5, total);
  } catch {
    return 5;
  }
}

async function getSerpApiQuotaStatus(env, authHeader, forceRefresh = false) {
  const serpKey = env && env.SERPAPI_KEY ? String(env.SERPAPI_KEY).trim() : "";
  if (!serpKey) {
    return {
      configured: false,
      allowed: false,
      reason: "Live instant checks run on the 9 AM / 9 PM EST schedule (SERPAPI_KEY not configured on Pages).",
    };
  }

  const nowMs = Date.now();
  if (!forceRefresh && cachedQuotaStatus && nowMs - cachedQuotaAt < QUOTA_CACHE_TTL_MS) {
    return cachedQuotaStatus;
  }

  try {
    const [acctRes, activeCallsPerRun] = await Promise.all([
      fetch(`https://serpapi.com/account.json?api_key=${encodeURIComponent(serpKey)}`),
      countActiveScheduledCallsPerRun(env, authHeader),
    ]);
    if (!acctRes.ok) {
      return {
        configured: true,
        allowed: false,
        reason: "Could not verify remaining SerpApi quota; instant search is paused to protect scheduled fetches.",
      };
    }
    const acct = await acctRes.json();
    const totalLeft =
      typeof acct.total_searches_left === "number"
        ? acct.total_searches_left
        : typeof acct.plan_searches_left === "number"
          ? acct.plan_searches_left
          : 0;
    const minReserveOverride = Number((env && env.MIN_SERPAPI_RESERVE) || 0);
    const evaluated = evaluateInstantQuota({
      totalSearchesLeft: totalLeft,
      activeCallsPerRun,
      minReserveOverride,
    });
    const status = { configured: true, active_calls_per_run: activeCallsPerRun, ...evaluated };
    cachedQuotaStatus = status;
    cachedQuotaAt = nowMs;
    return status;
  } catch {
    return {
      configured: true,
      allowed: false,
      reason: "Could not verify remaining SerpApi quota; instant search is paused to protect scheduled fetches.",
    };
  }
}

export async function onRequestGet(context) {
  try {
    const auth = await verifyUser(context.request);
    if (auth.error) return jsonResponse({ error: auth.error }, auth.status);
    const quota = await getSerpApiQuotaStatus(context.env, auth.authHeader);
    return jsonResponse(quota, 200);
  } catch (err) {
    return jsonResponse(
      { configured: false, allowed: false, error: `Quota check failed: ${err && err.message ? err.message : String(err)}` },
      500
    );
  }
}

export async function onRequestPost(context) {
  try {
    return await handleCheckRoute(context);
  } catch (err) {
    return jsonResponse(
      { error: `Live check failed: ${err && err.message ? err.message : String(err)}` },
      500
    );
  }
}

async function handleCheckRoute(context) {
  const { request, env } = context;

  const auth = await verifyUser(request);
  if (auth.error) return jsonResponse({ error: auth.error }, auth.status);
  const { userId, authHeader } = auth;

  if (!checkRateLimit(userId)) {
    return jsonResponse({ error: "Instant check limit reached (5 per 10 min). Try again shortly." }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const route = body && body.route;
  const routeKey = String((body && body.route_key) || "").trim();
  const currency = String((body && body.currency) || "CAD").trim().toUpperCase().slice(0, 3) || "CAD";
  if (!route || typeof route !== "object") {
    return jsonResponse({ error: "Missing route payload." }, 400);
  }

  const serpKey = env && env.SERPAPI_KEY ? String(env.SERPAPI_KEY).trim() : "";
  if (!serpKey) {
    return jsonResponse(
      {
        configured: false,
        allowed: false,
        message: "Live instant checks run on the 9 AM / 9 PM EST schedule (add SERPAPI_KEY to Pages secrets to enable on-demand checks).",
      },
      200
    );
  }

  // Enforce SerpApi monthly quota reserve before spending a credit
  const quota = await getSerpApiQuotaStatus(env, authHeader, true);
  if (!quota.allowed) {
    return jsonResponse(
      {
        configured: true,
        allowed: false,
        quota_protected: true,
        total_searches_left: quota.total_searches_left,
        reserved_for_scheduled: quota.reserved_for_scheduled,
        error: quota.reason,
      },
      429
    );
  }

  const params = new URLSearchParams({
    currency,
    hl: "en",
    api_key: serpKey,
  });

  if (route.max_stops !== null && route.max_stops !== undefined && [0, 1, 2].includes(Number(route.max_stops))) {
    params.set("stops", String(Number(route.max_stops) + 1));
  }
  if ([1, 2].includes(Number(route.carry_on_bags))) {
    params.set("bags", String(Number(route.carry_on_bags)));
  }
  if ([2, 3, 4].includes(Number(route.travel_class))) {
    params.set("travel_class", String(Number(route.travel_class)));
  }
  if (Number(route.adults) >= 2 && Number(route.adults) <= 9) {
    params.set("adults", String(Math.round(Number(route.adults))));
  }
  const incAir = normalizeAirlines(route.include_airlines);
  const excAir = incAir ? "" : normalizeAirlines(route.exclude_airlines);
  if (incAir) params.set("include_airlines", incAir);
  else if (excAir) params.set("exclude_airlines", excAir);

  const isMulti = Array.isArray(route.legs) && route.legs.length > 0;
  const isRange = !isMulti && Boolean(route.depart_date_end);

  if (isMulti) {
    params.set("engine", "google_flights");
    params.set("type", "3");
    params.set(
      "multi_city_json",
      JSON.stringify(
        route.legs.map((l) => ({
          departure_id: splitCodes(l.origin).join(","),
          arrival_id: splitCodes(l.destination).join(","),
          date: String(l.depart_date || "").trim(),
        }))
      )
    );
  } else if (isRange) {
    params.set("engine", "google_flights_calendar");
    params.set("departure_id", splitCodes(route.origin)[0] || "");
    params.set("arrival_id", splitCodes(route.destination)[0] || "");
    params.set("date_range_start", String(route.depart_date || "").trim());
    params.set("date_range_end", String(route.depart_date_end || "").trim());
    if (Number(route.trip_days) > 0) {
      params.set("type", "1");
      params.set("round_trip_days", String(Math.round(Number(route.trip_days))));
    } else {
      params.set("type", "2");
    }
  } else {
    params.set("engine", "google_flights");
    params.set("departure_id", splitCodes(route.origin)[0] || "");
    params.set("arrival_id", splitCodes(route.destination)[0] || "");
    params.set("outbound_date", String(route.depart_date || "").trim());
    if (route.return_date) {
      params.set("type", "1");
      params.set("return_date", String(route.return_date).trim());
    } else {
      params.set("type", "2");
    }
    if (Number(route.max_duration) >= 60 && Number(route.max_duration) <= 3000) {
      params.set("max_duration", String(Math.round(Number(route.max_duration))));
    }
    if (/^\d{1,2},\d{1,2}$/.test(String(route.outbound_times || "").trim())) {
      params.set("outbound_times", String(route.outbound_times).trim());
    }
  }

  const serpRes = await fetch(`https://serpapi.com/search?${params.toString()}`);
  if (!serpRes.ok) {
    return jsonResponse({ error: `Flight provider returned HTTP ${serpRes.status}` }, 502);
  }
  const data = await serpRes.json();
  if (data.error) {
    return jsonResponse({ error: String(data.error) }, 422);
  }

  // Decrement cached quota after a successful search
  if (cachedQuotaStatus && typeof cachedQuotaStatus.total_searches_left === "number") {
    const nextLeft = Math.max(0, cachedQuotaStatus.total_searches_left - 1);
    const updated = evaluateInstantQuota({
      totalSearchesLeft: nextLeft,
      activeCallsPerRun: cachedQuotaStatus.active_calls_per_run,
      minReserveOverride: Number((env && env.MIN_SERPAPI_RESERVE) || 0),
    });
    cachedQuotaStatus = { ...cachedQuotaStatus, ...updated };
    cachedQuotaAt = Date.now();
  }

  const googleFlightsUrl = data.search_metadata && data.search_metadata.google_flights_url ? data.search_metadata.google_flights_url : null;
  let price = null;
  let typicalLow = null;
  let details = { google_flights_url: googleFlightsUrl };

  if (isRange) {
    const raw = data.calendar || data.prices || [];
    const entries = raw
      .filter((x) => x && typeof x.price === "number" && x.price > 0)
      .map((x) => ({
        depart: String(x.departure || x.outbound_date || "").trim(),
        return: String(x.return || x.return_date || "").trim() || null,
        price: Number(x.price),
        low_price: Boolean(x.low_price),
      }))
      .sort((a, b) => a.price - b.price);
    if (!entries.length) {
      return jsonResponse({ error: "No priced flights found for this date range right now." }, 404);
    }
    price = entries[0].price;
    details = { mode: "date_range", google_flights_url: googleFlightsUrl, best_dates: entries.slice(0, 15) };
  } else {
    const maxDur = Number(route.max_duration) >= 60 ? Number(route.max_duration) : null;
    const offers = [];
    for (const group of ["best_flights", "other_flights"]) {
      for (const item of data[group] || []) {
        if (!item || typeof item.price !== "number" || item.price <= 0) continue;
        if (maxDur && typeof item.total_duration === "number" && item.total_duration > maxDur) continue;
        const flights = item.flights || [];
        const airlines = [...new Set(flights.map((f) => f.airline).filter(Boolean))];
        const segments = flights.map((f) => ({
          from: (f.departure_airport && f.departure_airport.id) || "",
          to: (f.arrival_airport && f.arrival_airport.id) || "",
          depart: (f.departure_airport && f.departure_airport.time) || "",
          arrive: (f.arrival_airport && f.arrival_airport.time) || "",
          airline: f.airline || "",
          flight_number: f.flight_number || "",
          duration: f.duration || null,
        }));
        offers.push({
          price: Number(item.price),
          category: group === "best_flights" ? "best" : "other",
          airlines,
          stops: Array.isArray(item.layovers) ? item.layovers.length : Math.max(0, segments.length - 1),
          total_duration: item.total_duration || null,
          segments,
          extensions: Array.isArray(item.extensions) ? item.extensions : [],
        });
      }
    }
    if (!offers.length) {
      return jsonResponse({ error: "No matching flights found with your current filters." }, 404);
    }
    offers.sort((a, b) => a.price - b.price || a.stops - b.stops);
    price = offers[0].price;
    const insights = data.price_insights || {};
    if (Array.isArray(insights.typical_price_range) && insights.typical_price_range[0] > 0) {
      typicalLow = Number(insights.typical_price_range[0]);
    }
    details = {
      google_flights_url: googleFlightsUrl,
      top_offers: offers.slice(0, 3),
      price_level: insights.price_level || null,
      typical_high: Array.isArray(insights.typical_price_range) && insights.typical_price_range[1] > 0 ? Number(insights.typical_price_range[1]) : null,
    };
  }

  const checkedAt = new Date().toISOString();
  const serviceKey = env && env.SUPABASE_SERVICE_ROLE_KEY ? String(env.SUPABASE_SERVICE_ROLE_KEY).trim() : "";
  if (serviceKey && routeKey) {
    const headers = { apikey: serviceKey, "Content-Type": "application/json", Prefer: "return=minimal" };
    if (!serviceKey.startsWith("sb_")) headers.Authorization = `Bearer ${serviceKey}`;
    await fetch(`${SUPABASE_URL}/rest/v1/price_history`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        route_key: routeKey,
        price,
        typical_low: typicalLow,
        details,
      }),
    }).catch(() => null);
  }

  return jsonResponse({
    configured: true,
    allowed: cachedQuotaStatus ? cachedQuotaStatus.allowed : true,
    quota_status: cachedQuotaStatus,
    route_key: routeKey,
    price,
    typical_low: typicalLow,
    checked_at: checkedAt,
    details,
  });
}
