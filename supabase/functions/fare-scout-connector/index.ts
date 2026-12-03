import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, content-type",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Fare Scout Connector API",
      version: "1.0.0",
      description:
        "Track flight prices (exact dates, flexible date ranges, multi-city) and combined train/bus/ferry trip costs. Use getDeals or listRoutes to inspect live prices and Google Flights booking links, and createRoute to track new trips.",
    },
    servers: [{ url: serverUrl, description: "Fare Scout Production Connector" }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Personal Fare Scout Connector API key (starts with fs_). Generate one in Fare Scout -> Routes & Settings.",
        },
      },
      schemas: {
        MultiCityLeg: {
          type: "object",
          required: ["origin", "destination", "depart_date"],
          properties: {
            origin: { type: "string", description: "Origin IATA airport code(s), e.g. YYZ" },
            destination: { type: "string", description: "Destination IATA airport code(s), e.g. IST" },
            depart_date: { type: "string", format: "date", description: "YYYY-MM-DD" },
          },
        },
        ExtraLeg: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["train", "bus", "ferry", "regional flight"], default: "train" },
            from: { type: "string", description: "Departure city or station, e.g. Winnipeg" },
            to: { type: "string", description: "Arrival city or station, e.g. Churchill" },
            round_trip: { type: "boolean", default: true },
            price: { type: "number", nullable: true, description: "Optional manual price; omit for auto-estimate" },
            url: { type: "string", nullable: true, description: "Optional booking URL" },
          },
        },
        CreateRouteInput: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", description: "Human-friendly trip label, e.g. Toronto to Tokyo" },
            origin: { type: "string", description: "Origin IATA code(s), comma-separated (for simple or flexible routes), e.g. YYZ" },
            destination: { type: "string", description: "Destination IATA code(s), comma-separated, e.g. HND,NRT" },
            depart_date: { type: "string", format: "date", description: "Exact departure date or earliest departure date (YYYY-MM-DD)" },
            return_date: { type: "string", format: "date", nullable: true, description: "Exact return date (omit for one-way or flexible date range)" },
            depart_date_end: { type: "string", format: "date", nullable: true, description: "Latest departure date for flexible date range search" },
            trip_days: { type: "integer", nullable: true, description: "Trip length in days for flexible round-trip range search" },
            legs: { type: "array", items: { $ref: "#/components/schemas/MultiCityLeg" }, nullable: true, description: "Ordered legs for multi-city open-jaw trips" },
            extra_legs: { type: "array", items: { $ref: "#/components/schemas/ExtraLeg" }, nullable: true, description: "Optional train/bus/ferry legs to include in total trip cost" },
            fallback_target_price: { type: "number", nullable: true, description: "Optional manual max price alert (omit for automatic target)" },
          },
        },
      },
    },
    paths: {
      "/routes": {
        get: {
          operationId: "listRoutes",
          summary: "List all tracked routes with live prices, history stats, and booking links",
          responses: {
            "200": { description: "User settings and enriched routes list" },
            "401": { description: "Missing or invalid Connector API key" },
          },
        },
        post: {
          operationId: "createRoute",
          summary: "Add a new flight route (exact dates, flexible range, or multi-city) to track",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/CreateRouteInput" } } },
          },
          responses: {
            "201": { description: "Created route" },
            "400": { description: "Invalid route payload" },
            "401": { description: "Missing or invalid Connector API key" },
          },
        },
      },
      "/deals": {
        get: {
          operationId: "getDeals",
          summary: "Get routes currently at or below their deal alert target, ready for booking",
          responses: {
            "200": { description: "Triggered deals with exact flight numbers and Google Flights booking URLs" },
            "401": { description: "Missing or invalid Connector API key" },
          },
        },
      },
      "/routes/{id}": {
        delete: {
          operationId: "deleteRoute",
          summary: "Remove a tracked route by ID",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Route deleted" },
            "401": { description: "Missing or invalid Connector API key" },
          },
        },
      },
    },
  };
}

function splitCodes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
}

function expandedSeriesKeys(route: Record<string, unknown>, currency: string): Array<{ key: string; label: string | null }> {
  const curr = String(currency || "CAD").trim().toUpperCase();
  const legs = route.legs as Array<Record<string, unknown>> | null | undefined;
  if (Array.isArray(legs) && legs.length > 0) {
    const parts = legs.map((leg) => {
      const orig = splitCodes(leg.origin).join(",");
      const dest = splitCodes(leg.destination).join(",");
      const depart = String(leg.depart_date ?? "").trim();
      return `${orig}-${dest}@${depart}`;
    });
    return [{ key: `MULTI|${parts.join(";")}|${curr}`, label: null }];
  }

  const origins = splitCodes(route.origin);
  const destinations = splitCodes(route.destination);
  const depart = String(route.depart_date ?? "").trim();
  const departEnd = String(route.depart_date_end ?? "").trim();
  const ret = String(route.return_date ?? "").trim() || "ONEWAY";
  if (!origins.length || !destinations.length || !depart) return [];

  const out: Array<{ key: string; label: string | null }> = [];
  const multiPair = origins.length > 1 || destinations.length > 1;
  for (const o of origins) {
    for (const d of destinations) {
      if (departEnd) {
        const td = Number(route.trip_days);
        const lenPart = Number.isFinite(td) && td > 0 ? `${Math.round(td)}D` : "ONEWAY";
        out.push({ key: `RANGE|${o}|${d}|${depart}..${departEnd}|${lenPart}|${curr}`, label: multiPair ? `${o}-${d}` : null });
      } else {
        out.push({ key: `SIMPLE|${o}|${d}|${depart}|${ret}|${curr}`, label: multiPair ? `${o}-${d}` : null });
      }
    }
  }
  return out;
}

function buildFallbackUrl(route: Record<string, unknown>, currency: string): string {
  const legs = route.legs as Array<Record<string, unknown>> | null | undefined;
  let q = "";
  if (Array.isArray(legs) && legs.length > 0) {
    q = "Flights " + legs.map((l) => `${l.origin} to ${l.destination} on ${l.depart_date}`).join(" and ");
  } else {
    q = `Flights from ${route.origin ?? ""} to ${route.destination ?? ""} on ${route.depart_date ?? ""}`;
    if (route.return_date) q += ` returning ${route.return_date}`;
  }
  return `https://www.google.com/travel/flights?hl=en&curr=${encodeURIComponent(currency)}&q=${encodeURIComponent(q)}`;
}

async function sbRest(path: string, init: RequestInit = {}): Promise<Response> {
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const headers: Record<string, string> = {
    apikey: serviceKey,
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };
  if (!serviceKey.startsWith("sb_")) {
    headers["Authorization"] = `Bearer ${serviceKey}`;
  }
  return await fetch(`${url.replace(/\/$/, "")}/rest/v1/${path}`, { ...init, headers });
}

async function authenticate(req: Request): Promise<Record<string, unknown> | null> {
  const authHeader = req.headers.get("authorization") || "";
  const apiKeyHeader = req.headers.get("x-api-key") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : apiKeyHeader.trim();
  if (!token) return null;

  const res = await sbRest(
    `user_settings?connector_api_key=eq.${encodeURIComponent(token)}&select=*&limit=1`
  );
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function loadEnrichedRoutes(userSettings: Record<string, unknown>) {
  const userId = String(userSettings.user_id);
  const currency = String(userSettings.currency || "CAD");
  const minPoints = Math.max(2, Number(userSettings.min_data_points_for_sd || 14));
  const discountPct = Number(userSettings.fallback_discount_pct || 10);

  const routesRes = await sbRest(
    `routes?user_id=eq.${encodeURIComponent(userId)}&select=*&order=created_at.asc`
  );
  if (!routesRes.ok) throw new Error(`Failed to fetch routes (HTTP ${routesRes.status})`);
  const routeRows: Array<Record<string, unknown>> = await routesRes.json();

  const keySet = new Set<string>();
  routeRows.forEach((r) => expandedSeriesKeys(r, currency).forEach(({ key }) => keySet.add(key)));
  const keys = Array.from(keySet);

  const historyByKey: Record<string, { prices: number[]; latestTypicalLow: number | null; latestCheckedAt: string | null; latestDetails: Record<string, unknown> | null }> = {};
  if (keys.length > 0) {
    const inClause = keys.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(",");
    const histRes = await sbRest(
      `price_history?route_key=in.(${encodeURIComponent(inClause)})&select=route_key,price,typical_low,checked_at,details&order=checked_at.asc`
    );
    if (histRes.ok) {
      const histRows: Array<Record<string, unknown>> = await histRes.json();
      for (const row of histRows) {
        const key = String(row.route_key || "");
        const price = Number(row.price);
        if (!key || !Number.isFinite(price) || price <= 0) continue;
        if (!historyByKey[key]) {
          historyByKey[key] = { prices: [], latestTypicalLow: null, latestCheckedAt: null, latestDetails: null };
        }
        historyByKey[key].prices.push(price);
        historyByKey[key].latestCheckedAt = String(row.checked_at || "");
        const tLow = Number(row.typical_low);
        if (Number.isFinite(tLow) && tLow > 0) historyByKey[key].latestTypicalLow = tLow;
        if (row.details && typeof row.details === "object") {
          historyByKey[key].latestDetails = row.details as Record<string, unknown>;
        }
      }
    }
  }

  const enriched = [];
  for (const r of routeRows) {
    const manualTarget = Number(r.fallback_target_price) > 0 ? Number(r.fallback_target_price) : null;
    const seriesList = expandedSeriesKeys(r, currency);

    for (const { key, label } of seriesList) {
      const h = historyByKey[key];
      const prices = h ? h.prices : [];
      const n = prices.length;
      const latest = n ? prices[n - 1] : null;
      const avg = n ? Math.round(prices.reduce((s, p) => s + p, 0) / n) : null;
      const lowest = n ? Math.round(Math.min(...prices)) : null;

      let alertTarget: number | null = null;
      let targetReason = "auto";
      if (n >= minPoints && avg !== null) {
        const variance = prices.reduce((s, p) => s + Math.pow(p - avg, 2), 0) / (n - 1);
        alertTarget = Math.round(avg - 2 * Math.sqrt(variance));
        targetReason = "mean_minus_2sd";
      } else if (manualTarget !== null) {
        alertTarget = Math.round(manualTarget);
        targetReason = "manual_max";
      } else if (h && h.latestTypicalLow) {
        alertTarget = Math.round(h.latestTypicalLow);
        targetReason = "google_typical_low";
      } else if (avg !== null) {
        alertTarget = Math.round(avg * (1 - discountPct / 100));
        targetReason = `${discountPct}pct_below_avg`;
      }

      const details = h?.latestDetails || null;
      const googleFlightsUrl =
        (details && typeof details.google_flights_url === "string" && details.google_flights_url) ||
        buildFallbackUrl(r, currency);

      const extraEstimates = Array.isArray(details?.extra_estimates)
        ? (details!.extra_estimates as Array<Record<string, unknown>>)
        : Array.isArray(r.extra_legs)
          ? (r.extra_legs as Array<Record<string, unknown>>)
          : [];
      const extraTotal = extraEstimates.reduce((s, ex) => s + (Number(ex.price) > 0 ? Number(ex.price) : 0), 0);

      const isDeal =
        latest !== null &&
        alertTarget !== null &&
        (targetReason === "mean_minus_2sd" ? latest < alertTarget : latest <= alertTarget);

      enriched.push({
        id: r.id,
        name: label ? `${r.name} (${label})` : r.name,
        route_key: key,
        currency,
        origin: r.origin,
        destination: r.destination,
        depart_date: r.depart_date,
        depart_date_end: r.depart_date_end,
        trip_days: r.trip_days,
        return_date: r.return_date,
        legs: r.legs,
        checks_recorded: n,
        latest_price: latest,
        average_price: avg,
        lowest_price: lowest,
        alert_target: alertTarget,
        alert_target_reason: targetReason,
        is_deal: isDeal,
        extra_transport: extraEstimates,
        extra_transport_total: extraTotal > 0 ? Math.round(extraTotal) : 0,
        estimated_total_trip_cost: latest !== null ? Math.round(latest + extraTotal) : null,
        last_checked_at: h?.latestCheckedAt || null,
        google_flights_url: googleFlightsUrl,
        reference_flights: Array.isArray(details?.top_offers) ? details!.top_offers : [],
        cheapest_dates_in_range: Array.isArray(details?.best_dates) ? details!.best_dates : [],
      });
    }
  }
  return enriched;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  // Normalize path whether invoked as /fare-scout-connector/... or /...
  const rawPath = url.pathname.replace(/^\/functions\/v1/, "").replace(/^\/fare-scout-connector/, "") || "/";
  const baseServerUrl = `${url.origin}/functions/v1/fare-scout-connector`;

  if (req.method === "GET" && (rawPath === "/" || rawPath === "/openapi.json")) {
    return jsonResponse(buildOpenApiSpec(baseServerUrl));
  }

  const userSettings = await authenticate(req);
  if (!userSettings) {
    return jsonResponse(
      { error: "Unauthorized. Provide your Fare Scout Connector API key via 'Authorization: Bearer fs_...'." },
      401
    );
  }

  try {
    if (req.method === "GET" && rawPath === "/routes") {
      const routes = await loadEnrichedRoutes(userSettings);
      return jsonResponse({
        currency: userSettings.currency || "CAD",
        alert_email: userSettings.alert_email,
        routes,
      });
    }

    if (req.method === "GET" && rawPath === "/deals") {
      const routes = await loadEnrichedRoutes(userSettings);
      const deals = routes.filter((r) => r.is_deal);
      return jsonResponse({
        currency: userSettings.currency || "CAD",
        deals_count: deals.length,
        deals,
        all_routes_count: routes.length,
        booking_guidance:
          "Always present the exact flight details, total price, and Google Flights link to the user and ask for explicit approval before completing any ticket purchase.",
      });
    }

    if (req.method === "POST" && rawPath === "/routes") {
      const body = await req.json();
      const name = String(body.name || "").trim();
      const isMulti = Array.isArray(body.legs) && body.legs.length > 0;
      const isRange = !isMulti && Boolean(body.depart_date_end);

      if (!name) return jsonResponse({ error: "Missing required field: name" }, 400);
      if (!isMulti && (!body.origin || !body.destination || !body.depart_date)) {
        return jsonResponse({ error: "Simple/range routes require origin, destination, and depart_date" }, 400);
      }

      const payload = {
        user_id: userSettings.user_id,
        name,
        origin: isMulti ? null : splitCodes(body.origin).join(","),
        destination: isMulti ? null : splitCodes(body.destination).join(","),
        depart_date: isMulti ? null : String(body.depart_date).trim(),
        depart_date_end: isRange ? String(body.depart_date_end).trim() : null,
        trip_days: isRange && Number(body.trip_days) > 0 ? Math.round(Number(body.trip_days)) : null,
        return_date: isMulti || isRange ? null : (body.return_date ? String(body.return_date).trim() : null),
        legs: isMulti ? body.legs : null,
        extra_legs: Array.isArray(body.extra_legs) && body.extra_legs.length ? body.extra_legs : null,
        fallback_target_price: Number(body.fallback_target_price) > 0 ? Number(body.fallback_target_price) : null,
        updated_at: new Date().toISOString(),
      };

      const insertRes = await sbRest("routes", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(payload),
      });
      if (!insertRes.ok) {
        const errText = await insertRes.text();
        return jsonResponse({ error: `Insert failed: ${errText}` }, 400);
      }
      const created = await insertRes.json();
      return jsonResponse({ route: Array.isArray(created) ? created[0] : created }, 201);
    }

    if (req.method === "DELETE" && rawPath.startsWith("/routes/")) {
      const routeId = decodeURIComponent(rawPath.slice("/routes/".length)).trim();
      if (!routeId) return jsonResponse({ error: "Missing route id" }, 400);
      const delRes = await sbRest(
        `routes?id=eq.${encodeURIComponent(routeId)}&user_id=eq.${encodeURIComponent(String(userSettings.user_id))}`,
        { method: "DELETE" }
      );
      if (!delRes.ok) return jsonResponse({ error: `Delete failed (HTTP ${delRes.status})` }, 400);
      return jsonResponse({ deleted: true, id: routeId });
    }

    return jsonResponse({ error: "Not found. Try GET /openapi.json, GET /routes, GET /deals, POST /routes, or DELETE /routes/{id}." }, 404);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
