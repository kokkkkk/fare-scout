import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function buildProtectedResourceMetadata(baseServerUrl: string, supabaseUrl: string) {
  return {
    resource: baseServerUrl,
    resource_name: "Fare Scout",
    authorization_servers: [`${supabaseUrl.replace(/\/$/, "")}/auth/v1`],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "email", "profile"],
  };
}

function unauthorizedResponse(baseServerUrl: string): Response {
  const resourceMetadataUrl = `${baseServerUrl}/.well-known/oauth-protected-resource`;
  return jsonResponse(
    { error: "Unauthorized. Authenticate via OAuth 2.1 or Bearer API key." },
    401,
    {
      "WWW-Authenticate": `Bearer realm="fare-scout", resource_metadata="${resourceMetadataUrl}"`,
    }
  );
}

const MCP_TOOLS = [
  {
    name: "list_routes",
    title: "List Tracked Flight Routes",
    description:
      "Retrieve all tracked flight routes for the authenticated user along with live pricing and quota info. Returns { plan, max_routes, currency, routes[] } where each route includes its UUID, latest/average/lowest price, active alert target & reason, reference flights, cheapest flexible dates, airline baggage & train/bus/ferry estimates, and Google Flights URL. Use this before calling delete_route (to look up a route UUID) or create_route (to check remaining plan quota). Returns an empty routes array for new accounts.",
    annotations: {
      title: "List Tracked Flight Routes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_deals",
    title: "Get Active Flight Deals",
    description:
      "Return only the user's tracked routes whose latest fare is currently at or below their alert target (Google Flights typical low, 2-SD statistical drop, running-average sensitivity, or manual max price). Returns { currency, deals_count, deals[], all_routes_count, booking_guidance }. If no routes are currently below target, returns deals_count: 0 with an empty deals array. Usage guideline: always present exact dates, total price (including any extra transport), and the booking URL to the user and ask for explicit approval before purchasing.",
    annotations: {
      title: "Get Active Flight Deals",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_route",
    title: "Add Tracked Flight Route",
    description:
      "Create and save a new tracked flight route for the authenticated user in one of three modes: (1) Exact Dates using origin, destination, depart_date, and optional return_date; (2) Flexible Date Range using origin, destination, depart_date, depart_date_end, and optional trip_days; or (3) Multi-City / Open-Jaw using legs[]. Prices are fetched automatically on the twice-daily schedule (9 AM / 9 PM EST). Returns { route } with the newly assigned UUID. Failure modes: returns an error if required fields for the chosen mode are missing, if dates/codes are invalid, or if the user has reached their plan route quota (3 routes on Free, 20 on Pro — check list_routes first or delete an old route).",
    annotations: {
      title: "Add Tracked Flight Route",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Short human-readable trip label, e.g. 'Toronto to Tokyo'" },
        origin: { type: "string", description: "Origin 3-letter IATA airport code(s), comma-separated (required for exact/flexible modes), e.g. 'YYZ'" },
        destination: { type: "string", description: "Destination 3-letter IATA airport code(s), comma-separated (required for exact/flexible modes), e.g. 'HND,NRT'" },
        depart_date: { type: "string", description: "Exact departure date or start of flexible window in YYYY-MM-DD format (required for exact/flexible modes)" },
        return_date: { type: "string", description: "Exact return date in YYYY-MM-DD format; omit for one-way or flexible range" },
        depart_date_end: { type: "string", description: "End of flexible departure window in YYYY-MM-DD format (enables flexible calendar search)" },
        trip_days: { type: "integer", minimum: 1, maximum: 365, description: "Round-trip duration in days for flexible date range search; omit for one-way" },
        legs: {
          type: "array",
          description: "Ordered flight legs for multi-city/open-jaw mode (each leg requires origin, destination, depart_date)",
          items: {
            type: "object",
            required: ["origin", "destination", "depart_date"],
            properties: {
              origin: { type: "string", description: "3-letter IATA origin airport code" },
              destination: { type: "string", description: "3-letter IATA destination airport code" },
              depart_date: { type: "string", description: "Departure date in YYYY-MM-DD format" },
              checked_bags: { type: "integer", enum: [0, 1, 2], description: "Optional checked bags for this specific flight leg (0-2)" },
            },
          },
        },
        extra_legs: {
          type: "array",
          description: "Optional train, bus, ferry, or regional flight legs (e.g. VIA Rail or Calm Air) added to total trip cost",
          items: {
            type: "object",
            properties: {
              mode: { type: "string", enum: ["train", "bus", "ferry", "regional flight"] },
              from: { type: "string", description: "Origin city or station" },
              to: { type: "string", description: "Destination city or station" },
              round_trip: { type: "boolean", description: "True for round-trip, false for one-way" },
              price: { type: "number", description: "Optional manual price override; omit to auto-estimate" },
              url: { type: "string", description: "Optional booking URL" },
            },
          },
        },
        max_stops: { type: "integer", enum: [0, 1, 2], description: "Optional max stops filter: 0 = Nonstop only, 1 = Max 1 stop, 2 = Max 2 stops (omit for any)" },
        travel_class: { type: "integer", enum: [1, 2, 3, 4], description: "Cabin class: 1 = Economy (default), 2 = Premium Economy, 3 = Business, 4 = First" },
        adults: { type: "integer", minimum: 1, maximum: 9, description: "Number of adult passengers (default 1)" },
        include_airlines: { type: "string", description: "Optional comma-separated IATA airline codes or alliance (STAR_ALLIANCE, ONEWORLD, SKYTEAM)" },
        exclude_airlines: { type: "string", description: "Optional comma-separated IATA airline codes to exclude" },
        max_duration: { type: "integer", minimum: 60, maximum: 3000, description: "Optional max total flight duration in minutes" },
        outbound_times: { type: "string", description: "Optional departure hour window, e.g. '6,12' (morning) or '6,22' (no red-eyes)" },
        trip_days_max: { type: "integer", minimum: 1, maximum: 365, description: "Optional max round-trip duration in days for flexible range (e.g. 10-14 days)" },
        carry_on_bags: { type: "integer", enum: [0, 1, 2], description: "Carry-on bags included in Google Flights search (0 = personal item only, 1 = 1 carry-on, 2 = 2 carry-ons)" },
        checked_bags: { type: "integer", enum: [0, 1, 2], description: "Default checked bags for both directions if outbound/return are not specified separately (0-2)" },
        fallback_target_price: { type: "number", description: "Optional manual max price alert threshold in the user's currency; omit to use automatic targets" },
        booked_price: { type: "number", description: "Optional booked ticket price; when set, alerts only if fare drops below booked price for airline credit" },
        is_paused: { type: "boolean", description: "Set true to pause tracking and alerts without deleting the route" },
      },
    },
  },
  {
    name: "delete_route",
    title: "Delete Tracked Flight Route",
    description:
      "Permanently delete a tracked flight route from the authenticated user's account and stop all future price-drop alerts for it. This action cannot be undone (the route must be recreated via create_route if needed), though shared anonymous historical price trends remain intact. Usage guidelines: call list_routes first to retrieve the exact route UUID, and confirm the route name with the user before deleting. Returns { deleted: true, id } on success; safe to retry (idempotent) if the route was already deleted. Failure modes: returns an error if id is missing, malformed, or cannot be deleted due to a database error (routes belonging to other users cannot be affected).",
    annotations: {
      title: "Delete Tracked Flight Route",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          format: "uuid",
          description: "UUID of the tracked route to permanently delete, obtained from list_routes (e.g. '550e8400-e29b-41d4-a716-446655440000').",
        },
      },
    },
  },
  {
    name: "update_route",
    title: "Update Tracked Flight Route",
    description:
      "Partially update an existing tracked flight route belonging to the authenticated user. Only the fields supplied in the request are modified; omitted fields remain unchanged (pass null to clear optional fields such as return_date, max_stops, fallback_target_price, or extra_legs). Usage guidelines: call list_routes first to obtain the exact route UUID, and confirm major changes (such as dates or airports) with the user. Returns { route } containing the updated route record. Failure modes: returns an error if id is missing or malformed, if no updatable fields are provided, if the route does not exist or belongs to another user, or if validation fails.",
    annotations: {
      title: "Update Tracked Flight Route",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          format: "uuid",
          description: "UUID of the tracked route to update, obtained from list_routes (e.g. '550e8400-e29b-41d4-a716-446655440000').",
        },
        name: { type: "string", description: "Updated human-readable trip label, e.g. 'Toronto to Tokyo (Spring)'" },
        origin: { type: "string", description: "Updated origin 3-letter IATA airport code(s), comma-separated, e.g. 'YYZ'" },
        destination: { type: "string", description: "Updated destination 3-letter IATA airport code(s), comma-separated, e.g. 'HND,NRT'" },
        depart_date: { type: "string", description: "Updated departure date or start of flexible window in YYYY-MM-DD format" },
        return_date: { type: ["string", "null"], description: "Updated return date in YYYY-MM-DD format, or null to switch to one-way" },
        depart_date_end: { type: ["string", "null"], description: "Updated end of flexible departure window in YYYY-MM-DD format, or null to disable flexible range" },
        trip_days: { type: ["integer", "null"], minimum: 1, maximum: 365, description: "Updated round-trip duration in days for flexible range, or null for one-way" },
        legs: {
          type: ["array", "null"],
          description: "Updated ordered flight legs for multi-city/open-jaw mode, or null to clear",
          items: {
            type: "object",
            required: ["origin", "destination", "depart_date"],
            properties: {
              origin: { type: "string", description: "3-letter IATA origin airport code" },
              destination: { type: "string", description: "3-letter IATA destination airport code" },
              depart_date: { type: "string", description: "Departure date in YYYY-MM-DD format" },
              checked_bags: { type: "integer", enum: [0, 1, 2], description: "Optional checked bags for this specific leg (0-2)" },
            },
          },
        },
        extra_legs: {
          type: ["array", "null"],
          description: "Updated train, bus, ferry, or regional flight legs, or null to clear",
          items: {
            type: "object",
            properties: {
              mode: { type: "string", enum: ["train", "bus", "ferry", "regional flight"] },
              from: { type: "string", description: "Origin city or station" },
              to: { type: "string", description: "Destination city or station" },
              round_trip: { type: "boolean", description: "True for round-trip, false for one-way" },
              price: { type: "number", description: "Optional manual price override" },
              url: { type: "string", description: "Optional booking URL" },
            },
          },
        },
        max_stops: { type: ["integer", "null"], enum: [0, 1, 2, null], description: "Updated max stops filter (0 = Nonstop, 1 = Max 1 stop, 2 = Max 2 stops, null = Any)" },
        travel_class: { type: "integer", enum: [1, 2, 3, 4], description: "Cabin class: 1 = Economy, 2 = Premium Economy, 3 = Business, 4 = First" },
        adults: { type: "integer", minimum: 1, maximum: 9, description: "Number of adult passengers (1-9)" },
        include_airlines: { type: ["string", "null"], description: "Comma-separated IATA codes or alliance (STAR_ALLIANCE, ONEWORLD, SKYTEAM), or null to clear" },
        exclude_airlines: { type: ["string", "null"], description: "Comma-separated IATA codes to exclude, or null to clear" },
        max_duration: { type: ["integer", "null"], minimum: 60, maximum: 3000, description: "Max flight duration in minutes, or null to clear" },
        outbound_times: { type: ["string", "null"], description: "Departure hour window e.g. '6,22', or null to clear" },
        trip_days_max: { type: ["integer", "null"], minimum: 1, maximum: 365, description: "Max trip length in days for flexible range, or null to clear" },
        carry_on_bags: { type: "integer", enum: [0, 1, 2], description: "Updated carry-on bags included in Google Flights search (0-2)" },
        checked_bags: { type: "integer", enum: [0, 1, 2], description: "Updated default checked bags for both directions (0-2)" },
        checked_bags_outbound: { type: ["integer", "null"], enum: [0, 1, 2, null], description: "Optional outbound-only checked bags override (0-2, or null to inherit checked_bags)" },
        checked_bags_return: { type: ["integer", "null"], enum: [0, 1, 2, null], description: "Optional return-only checked bags override (0-2, or null to inherit checked_bags)" },
        fallback_target_price: { type: ["number", "null"], description: "Updated manual max price alert threshold in the user's currency, or null to use automatic targets" },
        booked_price: { type: ["number", "null"], description: "Booked ticket price for credit-drop tracking, or null to clear" },
        is_paused: { type: "boolean", description: "Pause or resume tracking for this route" },
      },
    },
  },
  {
    name: "get_price_history",
    title: "Get Route Price History",
    description:
      "Retrieve chronological price-check history and trend statistics for one of the authenticated user's tracked routes. Returns { route_id, name, currency, series[] } where each series includes route_key, checks_count, latest_price, average_price, min_price, max_price, trend_direction ('up' | 'down' | 'flat' | 'insufficient_data'), and chronological points[{ checked_at, price, typical_low }]. Usage guidelines: call list_routes first to look up the route UUID; use this when the user asks whether fares are rising or falling or whether to buy now vs wait. Returns an empty points array if the route has not been checked yet. Failure modes: returns an error if id is missing, malformed, or does not belong to the authenticated user.",
    annotations: {
      title: "Get Route Price History",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          format: "uuid",
          description: "UUID of the tracked route, obtained from list_routes (e.g. '550e8400-e29b-41d4-a716-446655440000').",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 180,
          description: "Maximum number of most recent price checks to return per route series (default 30, range 1-180).",
        },
      },
    },
  },
  {
    name: "get_trending_fares",
    title: "Get Trending Flight Fares",
    description:
      "Retrieve recent anonymous trending flight fares monitored across Fare Scout (including popular global routes refreshed daily), even if the user has no tracked routes yet. Supports optional filtering by origin or destination 3-letter IATA airport code and a result limit. Returns { count, fares[] } where each fare includes route_key, mode ('exact' | 'flexible' | 'multi_city'), origin, destination, schedule, currency, latest_price, lowest_price, typical_low, is_below_typical, checks_count, and last_checked_at. Usage guidelines: use this to help new users discover current cheap routes or benchmark fares before creating a tracked route with create_route. Returns an empty fares array if no recent fares match the filters.",
    annotations: {
      title: "Get Trending Flight Fares",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        origin: {
          type: "string",
          description: "Optional 3-letter IATA origin airport code filter (e.g. 'YYZ', 'JFK', 'LAX').",
        },
        destination: {
          type: "string",
          description: "Optional 3-letter IATA destination airport code filter (e.g. 'NRT', 'LHR', 'CDG').",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Maximum number of trending routes to return (default 10, range 1-25).",
        },
      },
    },
  },
];

function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Fare Scout Connector API",
      version: "1.2.0",
      description:
        "Track flight prices (exact dates, flexible date ranges, multi-city) and combined train/bus/ferry trip costs. Supports both standard OAuth 2.1 (MCP Streamable HTTP) and Bearer API keys.",
    },
    servers: [{ url: serverUrl, description: "Fare Scout Production Connector" }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "OAuth 2.1 access token or Fare Scout Connector API key (fs_...).",
        },
      },
    },
    paths: {
      "/routes": {
        get: { operationId: "listRoutes", summary: "List all tracked routes with live prices and booking links", responses: { "200": { description: "OK" } } },
        post: { operationId: "createRoute", summary: "Add a new flight route to track", responses: { "201": { description: "Created" } } },
      },
      "/deals": {
        get: { operationId: "getDeals", summary: "Get routes currently at or below their alert target", responses: { "200": { description: "OK" } } },
      },
      "/routes/{id}": {
        patch: {
          operationId: "updateRoute",
          summary: "Partially update a tracked route by ID",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": { description: "Updated" } },
        },
        delete: {
          operationId: "deleteRoute",
          summary: "Remove a tracked route by ID",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": { description: "Deleted" } },
        },
      },
      "/routes/{id}/history": {
        get: {
          operationId: "getPriceHistory",
          summary: "Get chronological price history for a tracked route",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": { description: "OK" } },
        },
      },
      "/trending": {
        get: { operationId: "getTrendingFares", summary: "Get recent anonymous trending flight fares", responses: { "200": { description: "OK" } } },
      },
    },
  };
}

function splitCodes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
}

function normalizeAirlineCodes(value: unknown): string {
  if (!value) return "";
  const raw = Array.isArray(value) ? value.join(",") : String(value);
  const tokens: string[] = [];
  for (const part of raw.split(",")) {
    const code = part.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "");
    if (["STAR_ALLIANCE", "ONEWORLD", "SKYTEAM"].includes(code) || (code.length >= 2 && code.length <= 3)) {
      if (!tokens.includes(code)) tokens.push(code);
    }
  }
  return tokens.sort().join(",");
}

function expandedSeriesKeys(route: Record<string, unknown>, currency: string): Array<{ key: string; label: string | null }> {
  const curr = String(currency || "CAD").trim().toUpperCase();
  const rawMs = route.max_stops;
  const stopsSuffix =
    rawMs !== null && rawMs !== undefined && rawMs !== "" && [0, 1, 2].includes(Number(rawMs))
      ? `|S${Number(rawMs)}`
      : "";
  const rawBags = route.carry_on_bags;
  const bagsSuffix =
    rawBags !== null && rawBags !== undefined && rawBags !== "" && [1, 2].includes(Number(rawBags))
      ? `|B${Number(rawBags)}`
      : "";
  const rawClass = Number(route.travel_class);
  const classSuffix = [2, 3, 4].includes(rawClass) ? `|C${rawClass}` : "";
  const rawAdults = Number(route.adults);
  const adultsSuffix = Number.isFinite(rawAdults) && rawAdults >= 2 && rawAdults <= 9 ? `|A${Math.round(rawAdults)}` : "";
  const incAir = normalizeAirlineCodes(route.include_airlines);
  const excAir = incAir ? "" : normalizeAirlineCodes(route.exclude_airlines);
  const airSuffix = incAir ? `|IN=${incAir}` : (excAir ? `|EX=${excAir}` : "");
  const rawDur = Number(route.max_duration);
  const durSuffix = Number.isFinite(rawDur) && rawDur >= 60 && rawDur <= 3000 ? `|D${Math.round(rawDur)}` : "";
  const rawTime = String(route.outbound_times ?? "").trim();
  const timeSuffix = /^\d{1,2},\d{1,2}$/.test(rawTime) ? `|T${rawTime}` : "";
  const filterSuffix = `${stopsSuffix}${bagsSuffix}${classSuffix}${adultsSuffix}${airSuffix}${durSuffix}${timeSuffix}`;
  const legs = route.legs as Array<Record<string, unknown>> | null | undefined;
  if (Array.isArray(legs) && legs.length > 0) {
    const parts = legs.map((leg) => {
      const orig = splitCodes(leg.origin).join(",");
      const dest = splitCodes(leg.destination).join(",");
      const depart = String(leg.depart_date ?? "").trim();
      return `${orig}-${dest}@${depart}`;
    });
    return [{ key: `MULTI|${parts.join(";")}|${curr}${filterSuffix}`, label: null }];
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
        const tdMax = Number(route.trip_days_max);
        let lenPart = "ONEWAY";
        if (Number.isFinite(td) && td > 0) {
          lenPart = Number.isFinite(tdMax) && tdMax > td ? `${Math.round(td)}-${Math.round(tdMax)}D` : `${Math.round(td)}D`;
        }
        out.push({ key: `RANGE|${o}|${d}|${depart}..${departEnd}|${lenPart}|${curr}${filterSuffix}`, label: multiPair ? `${o}-${d}` : null });
      } else {
        out.push({ key: `SIMPLE|${o}|${d}|${depart}|${ret}|${curr}${filterSuffix}`, label: multiPair ? `${o}-${d}` : null });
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

  // 1. Static per-user Connector API key (fs_...)
  if (token.startsWith("fs_")) {
    const res = await sbRest(
      `user_settings?connector_api_key=eq.${encodeURIComponent(token)}&select=*&limit=1`
    );
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  // 2. Standard OAuth 2.1 / Supabase Auth Bearer JWT
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!.replace(/\/$/, "");
  const anonOrService = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: anonOrService,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!userRes.ok) return null;
  const authUser = await userRes.json();
  if (!authUser || !authUser.id) return null;

  const settingsRes = await sbRest(
    `user_settings?user_id=eq.${encodeURIComponent(authUser.id)}&select=*&limit=1`
  );
  if (settingsRes.ok) {
    const rows = await settingsRes.json();
    if (Array.isArray(rows) && rows.length > 0) return rows[0];
  }

  // Return default settings context for newly signed-in OAuth user
  const defaultSettings = {
    user_id: authUser.id,
    alert_email: authUser.email || "",
    currency: "CAD",
    min_data_points_for_sd: 14,
    fallback_discount_pct: 10,
    updated_at: new Date().toISOString(),
  };

  // Persist default user_settings so tracker.py immediately tracks routes created via OAuth/MCP
  await sbRest("user_settings?on_conflict=user_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify(defaultSettings),
  }).catch(() => null);

  return defaultSettings;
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
        max_stops: r.max_stops ?? null,
        carry_on_bags: Number(r.carry_on_bags ?? 0),
        checked_bags: Number(r.checked_bags ?? 0),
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

async function createRouteForUser(userSettings: Record<string, unknown>, body: Record<string, unknown>) {
  const name = String(body.name || "").trim();
  const isMulti = Array.isArray(body.legs) && body.legs.length > 0;
  const isRange = !isMulti && Boolean(body.depart_date_end);

  if (!name) throw new Error("Missing required field: name");
  if (!isMulti && (!body.origin || !body.destination || !body.depart_date)) {
    throw new Error("Simple/range routes require origin, destination, and depart_date");
  }

  const rawMs = body.max_stops;
  const maxStops =
    rawMs !== null && rawMs !== undefined && rawMs !== "" && [0, 1, 2].includes(Number(rawMs))
      ? Number(rawMs)
      : null;
  const carryOnBags = [0, 1, 2].includes(Number(body.carry_on_bags)) ? Number(body.carry_on_bags) : 0;
  const checkedBags = [0, 1, 2].includes(Number(body.checked_bags)) ? Number(body.checked_bags) : 0;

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
    max_stops: maxStops,
    travel_class: [1, 2, 3, 4].includes(Number(body.travel_class)) ? Number(body.travel_class) : 1,
    adults: Number(body.adults) >= 1 && Number(body.adults) <= 9 ? Math.round(Number(body.adults)) : 1,
    include_airlines: normalizeAirlineCodes(body.include_airlines) || null,
    exclude_airlines: normalizeAirlineCodes(body.include_airlines) ? null : (normalizeAirlineCodes(body.exclude_airlines) || null),
    max_duration: Number(body.max_duration) >= 60 && Number(body.max_duration) <= 3000 ? Math.round(Number(body.max_duration)) : null,
    outbound_times: /^\d{1,2},\d{1,2}$/.test(String(body.outbound_times ?? "").trim()) ? String(body.outbound_times).trim() : null,
    trip_days_max: isRange && Number(body.trip_days_max) > Number(body.trip_days || 0) ? Math.round(Number(body.trip_days_max)) : null,
    carry_on_bags: carryOnBags,
    checked_bags: checkedBags,
    fallback_target_price: Number(body.fallback_target_price) > 0 ? Number(body.fallback_target_price) : null,
    booked_price: Number(body.booked_price) > 0 ? Number(body.booked_price) : null,
    is_paused: Boolean(body.is_paused),
    updated_at: new Date().toISOString(),
  };

  const insertRes = await sbRest("routes", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(payload),
  });
  if (!insertRes.ok) {
    const errText = await insertRes.text();
    throw new Error(`Insert failed: ${errText}`);
  }
  const created = await insertRes.json();
  return Array.isArray(created) ? created[0] : created;
}

async function deleteRouteForUser(userSettings: Record<string, unknown>, routeId: string) {
  if (!routeId) throw new Error("Missing route id");
  const delRes = await sbRest(
    `routes?id=eq.${encodeURIComponent(routeId)}&user_id=eq.${encodeURIComponent(String(userSettings.user_id))}`,
    { method: "DELETE" }
  );
  if (!delRes.ok) throw new Error(`Delete failed (HTTP ${delRes.status})`);
  return { deleted: true, id: routeId };
}

async function updateRouteForUser(userSettings: Record<string, unknown>, body: Record<string, unknown>) {
  const routeId = String(body.id || "").trim();
  if (!routeId) throw new Error("Missing required field: id");
  const userId = String(userSettings.user_id);

  const checkRes = await sbRest(
    `routes?id=eq.${encodeURIComponent(routeId)}&user_id=eq.${encodeURIComponent(userId)}&select=id&limit=1`
  );
  if (!checkRes.ok) throw new Error(`Failed to verify route (HTTP ${checkRes.status})`);
  const existing = await checkRes.json();
  if (!Array.isArray(existing) || existing.length === 0) {
    throw new Error(`Route not found for this user: ${routeId}`);
  }

  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const trimmed = String(body.name || "").trim();
    if (!trimmed) throw new Error("Field 'name' cannot be empty");
    patch.name = trimmed;
  }
  if (body.origin !== undefined) {
    patch.origin = body.origin === null ? null : splitCodes(body.origin).join(",");
  }
  if (body.destination !== undefined) {
    patch.destination = body.destination === null ? null : splitCodes(body.destination).join(",");
  }
  if (body.depart_date !== undefined) {
    patch.depart_date = body.depart_date === null ? null : String(body.depart_date).trim();
  }
  if (body.return_date !== undefined) {
    patch.return_date = body.return_date === null || String(body.return_date).trim() === "" ? null : String(body.return_date).trim();
  }
  if (body.depart_date_end !== undefined) {
    patch.depart_date_end = body.depart_date_end === null || String(body.depart_date_end).trim() === "" ? null : String(body.depart_date_end).trim();
  }
  if (body.trip_days !== undefined) {
    patch.trip_days = body.trip_days === null ? null : (Number(body.trip_days) > 0 ? Math.round(Number(body.trip_days)) : null);
  }
  if (body.legs !== undefined) {
    patch.legs = Array.isArray(body.legs) && body.legs.length > 0 ? body.legs : null;
  }
  if (body.extra_legs !== undefined) {
    patch.extra_legs = Array.isArray(body.extra_legs) && body.extra_legs.length > 0 ? body.extra_legs : null;
  }
  if (body.max_stops !== undefined) {
    patch.max_stops = body.max_stops === null || body.max_stops === ""
      ? null
      : ([0, 1, 2].includes(Number(body.max_stops)) ? Number(body.max_stops) : null);
  }
  if (body.carry_on_bags !== undefined) {
    patch.carry_on_bags = [0, 1, 2].includes(Number(body.carry_on_bags)) ? Number(body.carry_on_bags) : 0;
  }
  if (body.checked_bags !== undefined) {
    patch.checked_bags = [0, 1, 2].includes(Number(body.checked_bags)) ? Number(body.checked_bags) : 0;
  }
  if (body.checked_bags_outbound !== undefined) {
    patch.checked_bags_outbound = body.checked_bags_outbound === null
      ? null
      : ([0, 1, 2].includes(Number(body.checked_bags_outbound)) ? Number(body.checked_bags_outbound) : null);
  }
  if (body.checked_bags_return !== undefined) {
    patch.checked_bags_return = body.checked_bags_return === null
      ? null
      : ([0, 1, 2].includes(Number(body.checked_bags_return)) ? Number(body.checked_bags_return) : null);
  }
  if (body.fallback_target_price !== undefined) {
    patch.fallback_target_price = body.fallback_target_price === null
      ? null
      : (Number(body.fallback_target_price) > 0 ? Number(body.fallback_target_price) : null);
  }
  if (body.travel_class !== undefined) {
    patch.travel_class = [1, 2, 3, 4].includes(Number(body.travel_class)) ? Number(body.travel_class) : 1;
  }
  if (body.adults !== undefined) {
    patch.adults = Number(body.adults) >= 1 && Number(body.adults) <= 9 ? Math.round(Number(body.adults)) : 1;
  }
  if (body.include_airlines !== undefined) {
    patch.include_airlines = body.include_airlines === null ? null : (normalizeAirlineCodes(body.include_airlines) || null);
  }
  if (body.exclude_airlines !== undefined) {
    patch.exclude_airlines = body.exclude_airlines === null ? null : (normalizeAirlineCodes(body.exclude_airlines) || null);
  }
  if (body.max_duration !== undefined) {
    patch.max_duration = body.max_duration === null ? null : (Number(body.max_duration) >= 60 && Number(body.max_duration) <= 3000 ? Math.round(Number(body.max_duration)) : null);
  }
  if (body.outbound_times !== undefined) {
    patch.outbound_times = body.outbound_times === null ? null : (/^\d{1,2},\d{1,2}$/.test(String(body.outbound_times).trim()) ? String(body.outbound_times).trim() : null);
  }
  if (body.trip_days_max !== undefined) {
    patch.trip_days_max = body.trip_days_max === null ? null : (Number(body.trip_days_max) > 0 ? Math.round(Number(body.trip_days_max)) : null);
  }
  if (body.booked_price !== undefined) {
    patch.booked_price = body.booked_price === null ? null : (Number(body.booked_price) > 0 ? Number(body.booked_price) : null);
  }
  if (body.is_paused !== undefined) {
    patch.is_paused = Boolean(body.is_paused);
  }

  if (Object.keys(patch).length === 0) {
    throw new Error("No updatable fields provided");
  }
  patch.updated_at = new Date().toISOString();

  const patchRes = await sbRest(
    `routes?id=eq.${encodeURIComponent(routeId)}&user_id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(patch),
    }
  );
  if (!patchRes.ok) {
    const errText = await patchRes.text();
    throw new Error(`Update failed: ${errText}`);
  }
  const updated = await patchRes.json();
  return Array.isArray(updated) ? updated[0] : updated;
}

async function getPriceHistoryForUser(userSettings: Record<string, unknown>, routeId: string, rawLimit?: unknown) {
  const id = String(routeId || "").trim();
  if (!id) throw new Error("Missing required field: id");
  const userId = String(userSettings.user_id);
  const currency = String(userSettings.currency || "CAD");
  const limitNum = Number(rawLimit);
  const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(180, Math.max(1, Math.round(limitNum))) : 30;

  const routeRes = await sbRest(
    `routes?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&select=*&limit=1`
  );
  if (!routeRes.ok) throw new Error(`Failed to fetch route (HTTP ${routeRes.status})`);
  const rows: Array<Record<string, unknown>> = await routeRes.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Route not found for this user: ${id}`);
  }
  const route = rows[0];
  const seriesList = expandedSeriesKeys(route, currency);
  const keys = seriesList.map((s) => s.key);

  const byKey: Record<string, Array<{ checked_at: string; price: number; typical_low: number | null }>> = {};
  if (keys.length > 0) {
    const inClause = keys.map((k) => `"${k.replace(/"/g, '\\"')}"`).join(",");
    const histRes = await sbRest(
      `price_history?route_key=in.(${encodeURIComponent(inClause)})&select=route_key,price,typical_low,checked_at&order=checked_at.asc`
    );
    if (histRes.ok) {
      const histRows: Array<Record<string, unknown>> = await histRes.json();
      for (const row of histRows) {
        const k = String(row.route_key || "");
        const price = Number(row.price);
        if (!k || !Number.isFinite(price) || price <= 0) continue;
        if (!byKey[k]) byKey[k] = [];
        const tLow = Number(row.typical_low);
        byKey[k].push({
          checked_at: String(row.checked_at || ""),
          price,
          typical_low: Number.isFinite(tLow) && tLow > 0 ? tLow : null,
        });
      }
    }
  }

  const series = seriesList.map(({ key, label }) => {
    const allPts = byKey[key] || [];
    const pts = allPts.slice(-limit);
    const prices = pts.map((p) => p.price);
    const n = prices.length;
    const latest = n ? prices[n - 1] : null;
    const avg = n ? Math.round(prices.reduce((s, p) => s + p, 0) / n) : null;
    const min = n ? Math.round(Math.min(...prices)) : null;
    const max = n ? Math.round(Math.max(...prices)) : null;

    let trendDirection: "up" | "down" | "flat" | "insufficient_data" = "insufficient_data";
    if (n >= 2 && latest !== null) {
      const baseline = prices[0];
      const deltaPct = baseline > 0 ? (latest - baseline) / baseline : 0;
      if (deltaPct <= -0.02) trendDirection = "down";
      else if (deltaPct >= 0.02) trendDirection = "up";
      else trendDirection = "flat";
    }

    return {
      route_key: key,
      label,
      checks_count: n,
      latest_price: latest,
      average_price: avg,
      min_price: min,
      max_price: max,
      trend_direction: trendDirection,
      points: pts,
    };
  });

  return {
    route_id: route.id,
    name: route.name,
    currency,
    series,
  };
}

function parseTrendingRouteKey(routeKey: string) {
  const parts = String(routeKey || "").split("|");
  if (parts[0] === "SIMPLE" && parts.length >= 6) {
    const schedule = parts[4] === "ONEWAY" ? `${parts[3]} (one-way)` : `${parts[3]} to ${parts[4]}`;
    return { mode: "exact" as const, origin: parts[1], destination: parts[2], schedule, currency: parts[5] || "CAD" };
  }
  if (parts[0] === "RANGE" && parts.length >= 6) {
    const len = parts[4] === "ONEWAY" ? "one-way" : `${parts[4].replace(/D$/, "")}-day`;
    return { mode: "flexible" as const, origin: parts[1], destination: parts[2], schedule: `Flexible ${parts[3].replace("..", " to ")} (${len})`, currency: parts[5] || "CAD" };
  }
  if (parts[0] === "MULTI" && parts.length >= 3) {
    const segs = parts[1].split(";").map((s) => s.split("@")[0].split("-"));
    const firstOrigin = segs[0]?.[0] || "";
    const lastDest = segs[segs.length - 1]?.[1] || "";
    return { mode: "multi_city" as const, origin: firstOrigin, destination: lastDest, schedule: `Multi-city (${segs.map(([o, d]) => `${o}-${d}`).join(" / ")})`, currency: parts[2] || "CAD" };
  }
  return null;
}

async function getTrendingFares(args: Record<string, unknown>) {
  const originFilter = args.origin ? String(args.origin).trim().toUpperCase() : "";
  const destFilter = args.destination ? String(args.destination).trim().toUpperCase() : "";
  const limitNum = Number(args.limit);
  const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(25, Math.max(1, Math.round(limitNum))) : 10;

  const res = await sbRest(
    `price_history?select=route_key,price,typical_low,checked_at&order=checked_at.desc&limit=250`
  );
  if (!res.ok) throw new Error(`Failed to fetch trending fares (HTTP ${res.status})`);
  const rows: Array<Record<string, unknown>> = await res.json();

  const grouped = new Map<
    string,
    { prices: number[]; latestPrice: number; latestTypicalLow: number | null; lastCheckedAt: string }
  >();
  for (const row of rows) {
    const key = String(row.route_key || "");
    const price = Number(row.price);
    if (!key || !Number.isFinite(price) || price <= 0) continue;
    const tLow = Number(row.typical_low);
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        prices: [price],
        latestPrice: price,
        latestTypicalLow: Number.isFinite(tLow) && tLow > 0 ? tLow : null,
        lastCheckedAt: String(row.checked_at || ""),
      });
    } else {
      existing.prices.push(price);
      if (existing.latestTypicalLow === null && Number.isFinite(tLow) && tLow > 0) {
        existing.latestTypicalLow = tLow;
      }
    }
  }

  const fares = [];
  for (const [key, info] of grouped.entries()) {
    const meta = parseTrendingRouteKey(key);
    if (!meta) continue;
    if (originFilter && meta.origin.toUpperCase() !== originFilter) continue;
    if (destFilter && meta.destination.toUpperCase() !== destFilter) continue;

    const lowest = Math.round(Math.min(...info.prices));
    const latest = Math.round(info.latestPrice);
    const typicalLow = info.latestTypicalLow !== null ? Math.round(info.latestTypicalLow) : null;
    fares.push({
      route_key: key,
      mode: meta.mode,
      origin: meta.origin,
      destination: meta.destination,
      schedule: meta.schedule,
      currency: meta.currency,
      latest_price: latest,
      lowest_price: lowest,
      typical_low: typicalLow,
      is_below_typical: typicalLow !== null ? latest <= typicalLow : false,
      checks_count: info.prices.length,
      last_checked_at: info.lastCheckedAt,
    });
    if (fares.length >= limit) break;
  }

  return { count: fares.length, fares };
}

async function handleMcpRpc(rpc: Record<string, unknown>, userSettings: Record<string, unknown>): Promise<Response> {
  const id = rpc.id ?? null;
  const method = String(rpc.method || "");
  const params = (rpc.params && typeof rpc.params === "object" ? rpc.params : {}) as Record<string, unknown>;

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: String(params.protocolVersion || "2025-03-26"),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "fare-scout", version: "1.2.0" },
      },
    });
  }

  if (method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    });
  }

  if (method === "tools/call") {
    const toolName = String(params.name || "");
    const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

    try {
      let resultData: unknown;
      if (toolName === "list_routes") {
        const routes = await loadEnrichedRoutes(userSettings);
        resultData = {
          plan: userSettings.plan || "free",
          max_routes: Number(userSettings.max_routes || 3),
          currency: userSettings.currency || "CAD",
          routes,
        };
      } else if (toolName === "get_deals") {
        const routes = await loadEnrichedRoutes(userSettings);
        const deals = routes.filter((r) => r.is_deal);
        resultData = {
          currency: userSettings.currency || "CAD",
          deals_count: deals.length,
          deals,
          all_routes_count: routes.length,
          booking_guidance:
            "Always show exact flight details, total price, and Google Flights URL to the user and ask for explicit approval before purchasing.",
        };
      } else if (toolName === "create_route") {
        const route = await createRouteForUser(userSettings, args);
        resultData = { route };
      } else if (toolName === "delete_route") {
        resultData = await deleteRouteForUser(userSettings, String(args.id || ""));
      } else if (toolName === "update_route") {
        const route = await updateRouteForUser(userSettings, args);
        resultData = { route };
      } else if (toolName === "get_price_history") {
        resultData = await getPriceHistoryForUser(userSettings, String(args.id || ""), args.limit);
      } else if (toolName === "get_trending_fares") {
        resultData = await getTrendingFares(args);
      } else {
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
      }

      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(resultData, null, 2) }],
          isError: false,
        },
      });
    } catch (err) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        },
      });
    }
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const supabaseUrl = (Deno.env.get("SUPABASE_URL") || url.origin).replace(/^http:\/\//, "https://").replace(/\/$/, "");
  const rawPath = url.pathname.replace(/^\/functions\/v1/, "").replace(/^\/fare-scout-connector/, "") || "/";
  const baseServerUrl = `${supabaseUrl}/functions/v1/fare-scout-connector`;

  // Public discovery endpoints (OAuth 2.1 RFC 9728 + OpenAPI)
  if (req.method === "GET" && rawPath.startsWith("/.well-known/oauth-protected-resource")) {
    return jsonResponse(buildProtectedResourceMetadata(baseServerUrl, supabaseUrl));
  }
  if (req.method === "GET" && (rawPath === "/" || rawPath === "/openapi.json")) {
    return jsonResponse(buildOpenApiSpec(baseServerUrl));
  }

  const userSettings = await authenticate(req);
  if (!userSettings) {
    return unauthorizedResponse(baseServerUrl);
  }

  try {
    // MCP Streamable HTTP JSON-RPC endpoint (POST /, POST /mcp, or POST /openapi.json)
    if (req.method === "POST" && (rawPath === "/" || rawPath === "/mcp" || rawPath === "/openapi.json")) {
      const rpc = await req.json();
      return await handleMcpRpc(rpc, userSettings);
    }

    // Standard REST / OpenAPI endpoints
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
      const created = await createRouteForUser(userSettings, body);
      return jsonResponse({ route: created }, 201);
    }

    if (req.method === "GET" && rawPath === "/trending") {
      const res = await getTrendingFares({
        origin: url.searchParams.get("origin") || undefined,
        destination: url.searchParams.get("destination") || undefined,
        limit: url.searchParams.get("limit") || undefined,
      });
      return jsonResponse(res);
    }

    if (req.method === "GET" && rawPath.startsWith("/routes/") && rawPath.endsWith("/history")) {
      const routeId = decodeURIComponent(rawPath.slice("/routes/".length, -"/history".length)).trim();
      const res = await getPriceHistoryForUser(userSettings, routeId, url.searchParams.get("limit") || undefined);
      return jsonResponse(res);
    }

    if (req.method === "PATCH" && rawPath.startsWith("/routes/")) {
      const routeId = decodeURIComponent(rawPath.slice("/routes/".length)).trim();
      const body = await req.json();
      const updated = await updateRouteForUser(userSettings, { ...body, id: routeId });
      return jsonResponse({ route: updated });
    }

    if (req.method === "DELETE" && rawPath.startsWith("/routes/")) {
      const routeId = decodeURIComponent(rawPath.slice("/routes/".length)).trim();
      const res = await deleteRouteForUser(userSettings, routeId);
      return jsonResponse(res);
    }

    return jsonResponse({ error: "Not found." }, 404);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
