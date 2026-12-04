const SUPABASE_URL = "https://vjennaakdmwsmlrucioj.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_56O88QGote3kxcViNCMMdg_AqZnxKmz";
const MODEL = "@cf/meta/llama-3.1-8b-instruct";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function cleanIata(code) {
  const s = String(code || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  return s.length === 3 ? s : "";
}

function cleanDate(val) {
  const s = String(val || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function clampInt(val, min, max, fallback = 0) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function extractJsonObject(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "").trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function sanitizeParsedTrip(parsed) {
  const rawMode = String(parsed.mode || "exact").toLowerCase();
  const rawLegs = Array.isArray(parsed.legs) ? parsed.legs : [];
  const validLegs = rawLegs
    .map((l) => ({
      origin: cleanIata(l && l.origin),
      destination: cleanIata(l && l.destination),
      depart_date: cleanDate(l && l.depart_date),
    }))
    .filter((l) => l.origin && l.destination && l.depart_date);

  const isMulti = rawMode === "multi_city" && validLegs.length >= 2;
  const origin = isMulti ? "" : cleanIata(parsed.origin);
  const destination = isMulti ? "" : cleanIata(parsed.destination);
  const departDate = isMulti ? "" : cleanDate(parsed.depart_date);
  const departDateEnd = !isMulti && rawMode === "flexible" ? cleanDate(parsed.depart_date_end) : "";
  const returnDate = !isMulti && !departDateEnd ? cleanDate(parsed.return_date) : "";
  const tripDays = departDateEnd ? clampInt(parsed.trip_days, 1, 365, null) : null;

  const rawExtras = Array.isArray(parsed.extra_legs) ? parsed.extra_legs : [];
  const extraLegs = rawExtras
    .map((ex) => {
      const m = String((ex && ex.mode) || "train").toLowerCase();
      const mode = ["train", "bus", "ferry", "other"].includes(m) ? m : "train";
      const from = String((ex && ex.from) || "").trim();
      const to = String((ex && ex.to) || "").trim();
      if (!from || !to) return null;
      return {
        mode,
        from,
        to,
        round_trip: ex.round_trip !== false,
        price: null,
        url: String((ex && ex.url) || "").trim(),
      };
    })
    .filter(Boolean);

  const rawMs = parsed.max_stops;
  const maxStops =
    rawMs !== null && rawMs !== undefined && rawMs !== "" && [0, 1, 2].includes(Number(rawMs))
      ? Number(rawMs)
      : null;

  const carryOnBags = clampInt(parsed.carry_on_bags, 0, 2, 1);
  const checkedBags = clampInt(parsed.checked_bags, 0, 2, 0);

  const fallbackName = isMulti
    ? validLegs.map((l) => l.origin).concat(validLegs[validLegs.length - 1].destination).join(" → ")
    : [origin, destination].filter(Boolean).join(" → ") || "New Route";

  const route = {
    name: String(parsed.name || "").trim() || fallbackName,
    origin,
    destination,
    depart_date: departDate,
    depart_date_end: departDateEnd,
    trip_days: tripDays,
    return_date: returnDate,
    legs: isMulti ? validLegs : [],
    extra_legs: extraLegs,
    max_stops: maxStops,
    carry_on_bags: carryOnBags,
    checked_bags: checkedBags,
    fallback_target_price:
      Number(parsed.fallback_target_price) > 0 ? Math.round(Number(parsed.fallback_target_price)) : null,
  };

  return {
    route,
    luggage_reason: String(parsed.luggage_reason || "").trim(),
    notes: String(parsed.notes || "").trim(),
  };
}

export async function onRequestPost(context) {
  const { request, env } = context;

  // 1. Verify Supabase user JWT so only signed-in Fare Scout users can invoke AI
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonResponse({ error: "Sign in to Fare Scout to use AI Trip Builder." }, 401);
  }
  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: authHeader,
      },
    });
    if (!userRes.ok) {
      return jsonResponse({ error: "Session expired. Please sign in again." }, 401);
    }
  } catch {
    return jsonResponse({ error: "Could not verify user session." }, 502);
  }

  if (!env || !env.AI) {
    return jsonResponse({ error: "Cloudflare Workers AI binding (AI) is not configured." }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const prompt = String((body && body.prompt) || "").trim();
  if (prompt.length < 4 || prompt.length > 600) {
    return jsonResponse({ error: "Please describe your trip in 4–600 characters." }, 400);
  }

  const today = cleanDate(body && body.today) || new Date().toISOString().slice(0, 10);
  const currency = String((body && body.currency) || "CAD").trim().toUpperCase().slice(0, 3);

  const systemPrompt = `You are Fare Scout's flight route & luggage planner. Convert a user's short trip description into a SINGLE valid JSON object (no markdown, no commentary outside JSON).

Today's date is ${today}. User currency is ${currency}. All dates MUST be in the future (after ${today}) in YYYY-MM-DD format.

Output schema:
{
  "name": "Short readable trip title (e.g. Toronto to Tokyo)",
  "mode": "exact" | "flexible" | "multi_city",
  "origin": "3-letter IATA airport code (only for exact/flexible, e.g. YYZ)",
  "destination": "3-letter IATA airport code (only for exact/flexible, e.g. NRT)",
  "depart_date": "YYYY-MM-DD (exact depart date, or start of flexible window)",
  "return_date": "YYYY-MM-DD or null (only for exact round-trip)",
  "depart_date_end": "YYYY-MM-DD or null (only for flexible date range, e.g. early Nov -> YYYY-11-01 to YYYY-11-15)",
  "trip_days": integer or null (only for flexible round-trip, e.g. 5 or 7; null if one-way),
  "legs": [{"origin":"IATA","destination":"IATA","depart_date":"YYYY-MM-DD"}] (ONLY when mode is multi_city, otherwise []),
  "extra_legs": [{"mode":"train"|"bus"|"ferry","from":"City","to":"City","round_trip":true}],
  "max_stops": 0 | 1 | 2 | null (0 if nonstop/direct requested, null if unspecified),
  "carry_on_bags": 0 | 1 | 2,
  "checked_bags": 0 | 1 | 2,
  "fallback_target_price": number or null (only if user states a budget/max price),
  "luggage_reason": "1 concise sentence explaining recommended carry-on and checked bags based on trip duration, season, destination, and user notes",
  "notes": "Optional short note if you picked a gateway airport or added train/ferry transport, else empty string"
}

Smart rules:
1. If user mentions a month or vague window (e.g. "early November for 5 days", "sometime in May for 2 weeks"), use mode="flexible" with depart_date, depart_date_end, and trip_days.
2. If user mentions flying into one city and returning from another (open-jaw) or visiting 2+ cities by air, use mode="multi_city" with legs[].
3. If destination is remote/rail-connected (e.g. Churchill, Manitoba -> fly into Winnipeg YWG + add train extra_leg Winnipeg to Churchill), use the major gateway airport and add the ground/ferry extra_leg.
4. Luggage guidance when user doesn't specify:
   - 1–3 day mild-weather trip: carry_on_bags=1, checked_bags=0 (or 0/0 if "backpack/light/budget")
   - 4–8 day regular trip: carry_on_bags=1, checked_bags=0
   - 9+ day trip OR winter/cold-weather destination (e.g. Churchill, Iceland, ski trip, winter gear): carry_on_bags=1, checked_bags=1
   - Always honor explicit user requests (e.g. "no checked bag", "2 checked bags", "carry-on only").`;

  try {
    const aiResult = await env.AI.run(MODEL, {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
      temperature: 0.1,
      max_tokens: 700,
    });

    const rawText = aiResult && (aiResult.response ?? aiResult.result ?? aiResult);
    const parsed = extractJsonObject(rawText);
    if (!parsed) {
      return jsonResponse({ error: "AI could not parse that trip description. Try adding cities and approximate dates." }, 422);
    }

    const result = sanitizeParsedTrip(parsed);
    const r = result.route;
    const hasRoute = (r.legs.length >= 2) || (r.origin && r.destination && r.depart_date);
    if (!hasRoute) {
      return jsonResponse({
        error: "Please include at least a departure city, destination, and rough travel dates.",
      }, 422);
    }

    return jsonResponse(result, 200);
  } catch (err) {
    return jsonResponse({ error: `AI parser failed: ${err && err.message ? err.message : "unknown error"}` }, 502);
  }
}
