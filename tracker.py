import csv
import html as html_lib
import json
import os
import re
import smtplib
import statistics
import sys
from dataclasses import dataclass
from itertools import product
from datetime import datetime, timedelta, timezone
from email.mime.text import MIMEText
from typing import Optional
import requests

CONFIG_FILE = "config.json"
HISTORY_FILE = "history.csv"
HISTORY_COLUMNS = ["timestamp", "route", "price", "typical_low"]


@dataclass
class FlightQuote:
    lowest_price: float
    typical_low: Optional[float] = None
    typical_high: Optional[float] = None
    price_level: Optional[str] = None
    details: Optional[dict] = None


def _serpapi_stops_param(route: dict) -> Optional[str]:
    raw = route.get("max_stops")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    # SerpApi google_flights stops: 1=Nonstop, 2=1 stop or fewer, 3=2 stops or fewer
    if val in (0, 1, 2):
        return str(val + 1)
    return None


def _serpapi_bags_param(route: dict) -> Optional[str]:
    raw = route.get("carry_on_bags")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    if val in (1, 2):
        return str(val)
    return None


def _serpapi_travel_class_param(route: dict) -> Optional[str]:
    raw = route.get("travel_class")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    if val in (2, 3, 4):
        return str(val)
    return None


def _serpapi_adults_param(route: dict) -> Optional[str]:
    raw = route.get("adults")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    if 2 <= val <= 9:
        return str(val)
    return None


def _normalize_airline_codes(value) -> str:
    if not value:
        return ""
    raw = ",".join(value) if isinstance(value, list) else str(value)
    tokens = []
    for part in raw.split(","):
        code = re.sub(r"[^A-Z0-9_]", "", part.strip().upper())
        if code in ("STAR_ALLIANCE", "ONEWORLD", "SKYTEAM") or (2 <= len(code) <= 3):
            if code not in tokens:
                tokens.append(code)
    return ",".join(sorted(tokens))


def _serpapi_max_duration_param(route: dict) -> Optional[str]:
    raw = route.get("max_duration")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    if 60 <= val <= 3000:
        return str(val)
    return None


def _serpapi_outbound_times_param(route: dict) -> Optional[str]:
    raw = str(route.get("outbound_times") or "").strip()
    if re.fullmatch(r"\d{1,2},\d{1,2}", raw):
        return raw
    return None


def is_route_expired(route: dict, today_iso: Optional[str] = None) -> bool:
    today = today_iso or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    legs = route.get("legs")
    if isinstance(legs, list) and legs:
        dates = [str(l.get("depart_date") or "").strip() for l in legs if str(l.get("depart_date") or "").strip()]
        return bool(dates) and all(d < today for d in dates)
    end_date = str(route.get("depart_date_end") or route.get("depart_date") or "").strip()
    return bool(end_date) and end_date < today


def fetch_lowest_price(route: dict, currency: str = "CAD") -> Optional[FlightQuote]:
    api_key = os.environ.get("SERPAPI_KEY")
    if not api_key:
        print("[Error] Missing SERPAPI_KEY environment variable")
        return None

    legs = route.get("legs")
    stops_param = _serpapi_stops_param(route)
    bags_param = _serpapi_bags_param(route)
    class_param = _serpapi_travel_class_param(route)
    adults_param = _serpapi_adults_param(route)
    include_airlines = _normalize_airline_codes(route.get("include_airlines"))
    exclude_airlines = "" if include_airlines else _normalize_airline_codes(route.get("exclude_airlines"))
    max_duration_param = _serpapi_max_duration_param(route)
    outbound_times_param = _serpapi_outbound_times_param(route)

    params = {
        "engine": "google_flights",
        "currency": route.get("currency", currency),
        "hl": "en",
        "api_key": api_key,
    }
    if stops_param:
        params["stops"] = stops_param
    if bags_param:
        params["bags"] = bags_param
    if class_param:
        params["travel_class"] = class_param
    if adults_param:
        params["adults"] = adults_param
    if include_airlines:
        params["include_airlines"] = include_airlines
    elif exclude_airlines:
        params["exclude_airlines"] = exclude_airlines
    if max_duration_param:
        params["max_duration"] = max_duration_param
    if outbound_times_param:
        params["outbound_times"] = outbound_times_param

    if legs:
        multi_city_legs = []
        for leg in legs:
            origin = normalize_airports(leg["origin"])
            destination = normalize_airports(leg["destination"])
            if not origin or not destination:
                print(f"[Error] {route['name']}: each multi-city leg needs an origin and destination")
                return None
            multi_city_legs.append({
                "departure_id": ",".join(origin),
                "arrival_id": ",".join(destination),
                "date": leg["depart_date"],
            })
        params["type"] = "3"
        params["multi_city_json"] = json.dumps(multi_city_legs)
        return fetch_from_serpapi(route, params)

    if route.get("depart_date_end"):
        base_cal_params = {
            "engine": "google_flights_calendar",
            "departure_id": route["origin"],
            "arrival_id": route["destination"],
            "date_range_start": route["depart_date"],
            "date_range_end": route["depart_date_end"],
            "currency": route.get("currency", currency),
            "hl": "en",
            "api_key": api_key,
        }
        if stops_param:
            base_cal_params["stops"] = stops_param
        if bags_param:
            base_cal_params["bags"] = bags_param
        if class_param:
            base_cal_params["travel_class"] = class_param
        if adults_param:
            base_cal_params["adults"] = adults_param
        if include_airlines:
            base_cal_params["include_airlines"] = include_airlines
        elif exclude_airlines:
            base_cal_params["exclude_airlines"] = exclude_airlines

        trip_days = route.get("trip_days")
        trip_days_max = route.get("trip_days_max")
        if isinstance(trip_days, (int, float)) and int(trip_days) > 0:
            min_d = int(trip_days)
            max_d = int(trip_days_max) if isinstance(trip_days_max, (int, float)) and int(trip_days_max) > min_d else min_d
            durations = [min_d] if max_d == min_d else [min_d, max_d]
            return fetch_calendar_from_serpapi(route, base_cal_params, round_trip_durations=durations)

        base_cal_params["type"] = "2"
        return fetch_calendar_from_serpapi(route, base_cal_params)

    params["departure_id"] = route["origin"]
    params["arrival_id"] = route["destination"]
    params["outbound_date"] = route["depart_date"]

    if route.get("return_date"):
        params["return_date"] = route["return_date"]
        params["type"] = "1"
    else:
        params["type"] = "2"

    return fetch_from_serpapi(route, params)


def fetch_calendar_from_serpapi(
    route: dict,
    params: dict,
    round_trip_durations: Optional[list[int]] = None,
) -> Optional[FlightQuote]:
    try:
        start_date = str(route.get("depart_date") or "").strip()
        end_date = str(route.get("depart_date_end") or "").strip()
        param_sets = []
        if round_trip_durations:
            for d in round_trip_durations:
                p = dict(params)
                p["type"] = "1"
                p["round_trip_days"] = str(d)
                param_sets.append(p)
        else:
            param_sets.append(dict(params))

        entries = []
        seen_pairs: set[tuple[str, Optional[str]]] = set()
        google_flights_url = None

        for p in param_sets:
            resp = requests.get("https://serpapi.com/search", params=p, timeout=30)
            resp.raise_for_status()
            data = resp.json()

            if data.get("error"):
                print(f"[Error] {route['name']}: SerpApi calendar error: {data['error']}")
                continue

            if not google_flights_url:
                meta = data.get("search_metadata")
                if isinstance(meta, dict) and isinstance(meta.get("google_flights_url"), str):
                    google_flights_url = meta["google_flights_url"]

            raw_entries = data.get("calendar") or data.get("prices") or []
            for item in raw_entries:
                if not isinstance(item, dict):
                    continue
                price = item.get("price")
                if not isinstance(price, (int, float)) or price <= 0:
                    continue
                dep = str(item.get("departure") or item.get("outbound_date") or "").strip()
                ret = str(item.get("return") or item.get("return_date") or "").strip() or None
                if dep and start_date and dep < start_date:
                    continue
                if dep and end_date and dep > end_date:
                    continue
                pair_key = (dep, ret)
                if pair_key in seen_pairs:
                    continue
                seen_pairs.add(pair_key)
                entries.append({
                    "depart": dep,
                    "return": ret,
                    "price": float(price),
                    "low_price": bool(item.get("low_price")),
                })

        if not entries:
            print(f"[Debug] {route['name']}: found 0 priced dates in range {start_date}..{end_date}")
            return None

        entries.sort(key=lambda e: (e["price"], e["depart"]))
        lowest = entries[0]

        details = {
            "mode": "date_range",
            "google_flights_url": google_flights_url,
            "best_dates": entries[:15],
        }

        ret_str = f" -> {lowest['return']}" if lowest.get("return") else " (One-way)"
        print(
            f"[Debug] {route['name']}: scanned {len(entries)} dates in {start_date}..{end_date} "
            f"(lowest={lowest['price']:.0f} on {lowest['depart']}{ret_str})"
        )

        return FlightQuote(
            lowest_price=lowest["price"],
            details=details,
        )
    except Exception as e:
        print(f"[Error] {route['name']}: {type(e).__name__}: {e}")
        return None


def extract_price_insights(data: dict) -> tuple[Optional[float], Optional[float], Optional[str]]:
    insights = data.get("price_insights")
    if not isinstance(insights, dict):
        return None, None, None

    typical_low: Optional[float] = None
    typical_high: Optional[float] = None
    typical_range = insights.get("typical_price_range")
    if isinstance(typical_range, list) and len(typical_range) >= 1:
        low = typical_range[0]
        if isinstance(low, (int, float)) and low > 0:
            typical_low = float(low)
        if len(typical_range) >= 2:
            high = typical_range[1]
            if isinstance(high, (int, float)) and high > 0:
                typical_high = float(high)

    price_level = insights.get("price_level")
    if not isinstance(price_level, str) or not price_level.strip():
        price_level = None

    return typical_low, typical_high, price_level


def summarize_offer(item: dict, group_key: str) -> dict:
    flights = item.get("flights") or []
    layovers = item.get("layovers") or []
    airlines = []
    segments = []
    for seg in flights:
        airline = seg.get("airline")
        if airline and airline not in airlines:
            airlines.append(airline)
        dep = seg.get("departure_airport") or {}
        arr = seg.get("arrival_airport") or {}
        segments.append({
            "from": dep.get("id") or "",
            "to": arr.get("id") or "",
            "depart": dep.get("time") or "",
            "arrive": arr.get("time") or "",
            "airline": airline or "",
            "flight_number": seg.get("flight_number") or "",
            "duration": seg.get("duration"),
        })

    stops = len(layovers) if layovers else max(0, len(segments) - 1)
    extensions = []
    for ext in (item.get("extensions") or []):
        if isinstance(ext, str) and ext.strip():
            extensions.append(ext.strip())
    return {
        "price": float(item["price"]),
        "category": "best" if group_key == "best_flights" else "other",
        "airlines": airlines,
        "stops": stops,
        "total_duration": item.get("total_duration"),
        "segments": segments,
        "extensions": extensions,
    }


def fetch_from_serpapi(route: dict, params: dict) -> Optional[FlightQuote]:
    try:
        resp = requests.get("https://serpapi.com/search", params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        if data.get("error"):
            print(f"[Error] {route['name']}: SerpApi error: {data['error']}")
            return None

        raw_max_stops = route.get("max_stops")
        max_stops = int(raw_max_stops) if isinstance(raw_max_stops, (int, float)) and not isinstance(raw_max_stops, bool) and int(raw_max_stops) in (0, 1, 2) else None
        raw_max_dur = route.get("max_duration")
        max_duration = int(raw_max_dur) if isinstance(raw_max_dur, (int, float)) and not isinstance(raw_max_dur, bool) and 60 <= int(raw_max_dur) <= 3000 else None

        offers = []
        for group_key in ("best_flights", "other_flights"):
            for item in data.get(group_key, []):
                price = item.get("price")
                if isinstance(price, (int, float)) and price > 0:
                    offer = summarize_offer(item, group_key)
                    if max_stops is not None and offer["stops"] > max_stops:
                        continue
                    if max_duration is not None and isinstance(offer.get("total_duration"), (int, float)) and offer["total_duration"] > max_duration:
                        continue
                    offers.append(offer)

        if not offers:
            print(f"[Debug] {route['name']}: found 0 priced itineraries")
            return None

        offers.sort(key=lambda o: (o["price"], o.get("stops", 99), o.get("total_duration") or 999999))
        lowest_price = offers[0]["price"]
        typical_low, typical_high, price_level = extract_price_insights(data)

        google_flights_url = None
        meta = data.get("search_metadata")
        if isinstance(meta, dict) and isinstance(meta.get("google_flights_url"), str):
            google_flights_url = meta["google_flights_url"]

        details = {
            "google_flights_url": google_flights_url,
            "top_offers": offers[:3],
            "price_level": price_level,
            "typical_high": typical_high,
        }

        if typical_low is not None:
            range_str = f"{typical_low:.0f}-{typical_high:.0f}" if typical_high is not None else f"{typical_low:.0f}"
            print(
                f"[Debug] {route['name']}: found {len(offers)} priced itineraries "
                f"(lowest={lowest_price:.0f}, typical={range_str}, level={price_level or 'n/a'})"
            )
        else:
            print(f"[Debug] {route['name']}: found {len(offers)} priced itineraries (lowest={lowest_price:.0f})")

        return FlightQuote(
            lowest_price=lowest_price,
            typical_low=typical_low,
            typical_high=typical_high,
            price_level=price_level,
            details=details,
        )
    except Exception as e:
        print(f"[Error] {route['name']}: {type(e).__name__}: {e}")
        return None


def normalize_airports(value) -> list[str]:
    if isinstance(value, list):
        values = value
    else:
        values = str(value or "").split(",")
    return [str(item).strip().upper() for item in values if str(item).strip()]


def expand_routes(route: dict) -> list[dict]:
    if route.get("legs"):
        return [dict(route)]

    origins = normalize_airports(route.get("origins", route.get("origin")))
    destinations = normalize_airports(route.get("destinations", route.get("destination")))
    if not origins or not destinations:
        return []

    expanded = []
    for origin, destination in product(origins, destinations):
        item = dict(route)
        item["origin"] = origin
        item["destination"] = destination
        if len(origins) > 1 or len(destinations) > 1:
            item["name"] = f"{route['name']} ({origin}-{destination})"
        expanded.append(item)
    return expanded


def load_history() -> dict[str, list[float]]:
    history: dict[str, list[float]] = {}
    if not os.path.exists(HISTORY_FILE):
        return history
    with open(HISTORY_FILE, mode="r", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            try:
                history.setdefault(row["route"], []).append(float(row["price"]))
            except (KeyError, ValueError, TypeError):
                continue
    return history


def append_history(route_name: str, price: float, typical_low: Optional[float] = None):
    file_exists = os.path.exists(HISTORY_FILE) and os.path.getsize(HISTORY_FILE) > 0
    if file_exists:
        with open(HISTORY_FILE, mode="r", newline="", encoding="utf-8") as f:
            rows = list(csv.reader(f))
        if rows and rows[0] == ["timestamp", "route", "price"]:
            upgraded = [HISTORY_COLUMNS] + [row + [""] * (len(HISTORY_COLUMNS) - len(row)) for row in rows[1:]]
            with open(HISTORY_FILE, mode="w", newline="", encoding="utf-8") as f:
                csv.writer(f).writerows(upgraded)

    with open(HISTORY_FILE, mode="a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow(HISTORY_COLUMNS)
        writer.writerow([
            datetime.now(timezone.utc).isoformat(),
            route_name,
            price,
            "" if typical_low is None else typical_low,
        ])


def _extract_prices_from_text(text: str) -> list[float]:
    if not text:
        return []
    # Match currency-prefixed or currency-suffixed prices like $250, CA$320, CAD 280, €45, £60, 250 CAD
    pattern = re.compile(
        r"(?:(?:CA|US|AU|HK|NT)?\$|€|£|¥|\b(?:CAD|USD|EUR|GBP|HKD|TWD)\s*)\s*(\d{1,4}(?:,\d{3})?(?:\.\d{1,2})?)"
        r"|(\d{1,4}(?:,\d{3})?(?:\.\d{1,2})?)\s*(?:CAD|USD|EUR|GBP|HKD|TWD)\b",
        re.IGNORECASE,
    )
    found = []
    for m in pattern.finditer(text):
        raw = (m.group(1) or m.group(2) or "").replace(",", "")
        try:
            val = float(raw)
        except ValueError:
            continue
        # Ignore implausible noise (tiny fees or years like 2026/2027)
        if 5 <= val <= 15000 and val not in (2024, 2025, 2026, 2027, 2028, 2029, 2030):
            found.append(val)
    return found


def estimate_extra_leg(leg: dict, currency: str, cache: dict) -> dict:
    origin = str(leg.get("from") or "").strip()
    dest = str(leg.get("to") or "").strip()
    mode = str(leg.get("mode") or "train").strip().lower()
    round_trip = bool(leg.get("round_trip", True))
    label = str(leg.get("label") or f"{mode.title()}: {origin} -> {dest}").strip()
    manual_price = leg.get("price")
    manual_url = str(leg.get("url") or "").strip() or None

    if isinstance(manual_price, (int, float)) and manual_price > 0:
        return {
            "label": label,
            "from": origin,
            "to": dest,
            "mode": mode,
            "round_trip": round_trip,
            "price": float(manual_price),
            "estimated": False,
            "url": manual_url,
        }

    if not origin or not dest:
        return {
            "label": label,
            "from": origin,
            "to": dest,
            "mode": mode,
            "round_trip": round_trip,
            "price": None,
            "estimated": True,
            "url": manual_url,
        }

    cache_key = (origin.lower(), dest.lower(), mode, round_trip, currency.upper())
    if cache_key in cache:
        cached = dict(cache[cache_key])
        cached["label"] = label
        if manual_url:
            cached["url"] = manual_url
        return cached

    api_key = os.environ.get("SERPAPI_KEY")
    result = {
        "label": label,
        "from": origin,
        "to": dest,
        "mode": mode,
        "round_trip": round_trip,
        "price": None,
        "estimated": True,
        "url": manual_url,
    }
    if not api_key:
        cache[cache_key] = result
        return result

    try:
        if mode == "regional flight":
            if "churchill" in origin.lower() or "churchill" in dest.lower():
                query = f"Calm Air {origin} to {dest} flight price {currency}"
            else:
                query = f"{origin} to {dest} regional flight ticket price {currency}"
        else:
            query = f"{origin} to {dest} {mode} ticket price {currency}"
        resp = requests.get(
            "https://serpapi.com/search",
            params={"engine": "google", "q": query, "hl": "en", "num": 6, "api_key": api_key},
            timeout=25,
        )
        resp.raise_for_status()
        data = resp.json()

        one_way_prices: list[float] = []
        round_trip_prices: list[float] = []
        best_url = manual_url

        snippets = []
        answer_box = data.get("answer_box")
        if isinstance(answer_box, dict):
            for k in ("answer", "snippet", "result"):
                if isinstance(answer_box.get(k), str):
                    snippets.append((answer_box[k], answer_box.get("link")))

        for item in data.get("organic_results") or []:
            if not isinstance(item, dict):
                continue
            link = item.get("link")
            text = " ".join(str(item.get(k) or "") for k in ("title", "snippet"))
            if text.strip():
                snippets.append((text, link))

        for text, link in snippets:
            prices = _extract_prices_from_text(text)
            if not prices:
                continue
            lower = text.lower()
            if not best_url and isinstance(link, str) and link.startswith("http"):
                best_url = link
            if "round trip" in lower or "round-trip" in lower or "return" in lower:
                round_trip_prices.extend(prices)
            else:
                one_way_prices.extend(prices)

        est_price: Optional[float] = None
        if round_trip and round_trip_prices:
            est_price = round(statistics.median(round_trip_prices))
        elif one_way_prices:
            base = statistics.median(one_way_prices)
            est_price = round(base * 2) if round_trip else round(base)
        elif round_trip_prices:
            base = statistics.median(round_trip_prices)
            est_price = round(base / 2) if not round_trip else round(base)

        result["price"] = float(est_price) if est_price and est_price > 0 else None
        if best_url:
            result["url"] = best_url
        print(f"[Debug] Extra leg '{label}': estimated={result['price']} {currency}")
    except Exception as e:
        print(f"[Warn] Extra leg '{label}' estimation failed: {type(e).__name__}: {e}")

    cache[cache_key] = result
    return result


# Published 1st / 2nd checked bag fees per direction in CAD + official policy URL
# (Used after fetching the cheapest flight's actual airline; unknown airlines fall back to cached web lookup)
AIRLINE_CHECKED_BAG_FEES: dict[str, tuple[float, float, str]] = {
    "air canada": (35.0, 50.0, "https://www.aircanada.com/ca/en/aco/home/plan/baggage/checked.html"),
    "westjet": (35.0, 50.0, "https://www.westjet.com/en-ca/baggage"),
    "porter": (35.0, 50.0, "https://www.flyporter.com/en-ca/travel-information/baggage/checked-allowance"),
    "flair": (59.0, 79.0, "https://flyflair.com/travel-info/baggage/allowance-and-fees"),
    "air transat": (35.0, 50.0, "https://www.airtransat.com/en-CA/travel-information/baggage/weight-dimensions"),
    "united": (50.0, 65.0, "https://www.united.com/en/us/checked-bag-fee-calculator/any-flights"),
    "delta": (50.0, 65.0, "https://www.delta.com/us/en/baggage/overview"),
    "american": (50.0, 65.0, "https://www.aa.com/i18n/travel-info/baggage/checked-baggage-policy.jsp"),
    "lufthansa": (100.0, 130.0, "https://www.lufthansa.com/ca/en/baggage-overview"),
    "klm": (95.0, 125.0, "https://www.klm.ca/information/baggage/checked-baggage-allowance"),
    "air france": (95.0, 125.0, "https://www.airfrance.ca/en/information/bagages/bagage-soute"),
    "british airways": (95.0, 125.0, "https://www.britishairways.com/content/information/baggage-essentials"),
    "turkish airlines": (0.0, 100.0, "https://www.turkishairlines.com/en-int/any-questions/free-baggage/"),
    "lot": (95.0, 125.0, "https://www.lot.com/ca/en/journey/baggage/checked-baggage"),
    "tap air portugal": (95.0, 130.0, "https://www.flytap.com/en-ca/baggage/hold-baggage"),
    "icelandair": (95.0, 135.0, "https://www.icelandair.com/support/baggage/"),
    "swiss": (100.0, 130.0, "https://www.swiss.com/ca/en/prepare/baggage/checked-baggage"),
    "ana": (0.0, 0.0, "https://www.ana.co.jp/en/ca/travel-information/baggage-information/checked-baggage/"),
    "jal": (0.0, 0.0, "https://www.jal.co.jp/jp/en/inter/baggage/checked/"),
    "cathay pacific": (0.0, 130.0, "https://www.cathaypacific.com/cx/en_CA/baggage/check-in-baggage.html"),
    "eva air": (0.0, 0.0, "https://www.evaair.com/en-global/fly-prepare/baggage/free-baggage/checked-baggage/"),
    "emirates": (0.0, 0.0, "https://www.emirates.com/ca/english/before-you-fly/baggage/checked-baggage/"),
    "qatar airways": (0.0, 0.0, "https://www.qatarairways.com/en-ca/baggage/allowance.html"),
    "ryanair": (55.0, 75.0, "https://www.ryanair.com/gb/en/useful-info/help-centre/fees"),
    "easyjet": (55.0, 75.0, "https://www.easyjet.com/en/help/baggage/cabin-bags-and-hold-luggage"),
    "calm air": (0.0, 50.0, "https://www.calmair.com/baggage"),
    "iberia": (95.0, 125.0, "https://www.iberia.com/ca/luggage/allowance/"),
    "air europa": (95.0, 125.0, "https://www.aireuropa.com/en/flights/baggage"),
    "vueling": (55.0, 75.0, "https://www.vueling.com/en/vueling-services/prepare-your-trip/luggage"),
    "ita airways": (95.0, 125.0, "https://www.ita-airways.com/en_ca/fly-ita/baggage/checked-baggage.html"),
    "air china": (0.0, 0.0, "https://www.airchina.ca/CA/GB/info/checked-baggage/"),
    "china eastern": (0.0, 0.0, "https://us.ceair.com/en/baggage.html"),
    "china southern": (0.0, 0.0, "https://www.csair.com/en/tourguide/luggage_service/"),
    "korean air": (0.0, 0.0, "https://www.koreanair.com/contents/plan-your-travel/baggage/checked-baggage/free-baggage"),
    "asiana": (0.0, 0.0, "https://flyasiana.com/C/US/EN/contents/free-baggage"),
    "singapore airlines": (0.0, 0.0, "https://www.singaporeair.com/en_UK/ca/travel-info/baggage/checked-baggage/"),
    "finnair": (95.0, 125.0, "https://www.finnair.com/ca-en/baggage-on-finnair-flights"),
    "sas": (95.0, 125.0, "https://www.flysas.com/en/travel-info/baggage/checked-baggage/"),
    "aer lingus": (95.0, 125.0, "https://www.aerlingus.com/prepare/bags/checked-baggage/"),
    "austrian": (100.0, 130.0, "https://www.austrian.com/ca/en/checked-baggage"),
    "brussels airlines": (95.0, 125.0, "https://www.brusselsairlines.com/ca/en/extra-services/baggage/checked-baggage"),
    "qantas": (0.0, 130.0, "https://www.qantas.com/ca/en/travel-info/baggage/checked-baggage.html"),
    "air new zealand": (0.0, 130.0, "https://www.airnewzealand.ca/checked-in-baggage"),
    "etihad": (0.0, 0.0, "https://www.etihad.com/en-ca/fly-etihad/baggage"),
    "jetblue": (50.0, 70.0, "https://www.jetblue.com/at-the-airport/baggage-information"),
    "alaska": (50.0, 65.0, "https://www.alaskaair.com/content/travel-info/baggage/checked-bags"),
    "southwest": (0.0, 0.0, "https://www.southwest.com/html/customer-service/baggage/checked-bags-pol.html"),
    "spirit": (65.0, 85.0, "https://www.spirit.com/optional-services"),
    "frontier": (65.0, 85.0, "https://www.flyfrontier.com/travel/travel-info/bag-options/"),
    "zipair": (70.0, 90.0, "https://www.zipair.net/en/service/baggage"),
    "starlux": (0.0, 0.0, "https://www.starlux-airlines.com/en-US/check-in-fly/baggage-information/checked-baggage"),
}

CURRENCY_FROM_CAD = {"CAD": 1.0, "USD": 0.72, "EUR": 0.67, "GBP": 0.57, "HKD": 5.6, "TWD": 23.2, "JPY": 110.0, "AUD": 1.12, "SGD": 0.97}


def _convert_cad(amount_cad: float, currency: str) -> float:
    rate = CURRENCY_FROM_CAD.get(str(currency or "CAD").upper(), 1.0)
    return round(amount_cad * rate)


def _lookup_airline_bag_fee(airline: str, currency: str, bag_cache: dict) -> tuple[float, float, str, str]:
    """Return (first_bag_fee, second_bag_fee, policy_url, source) in target currency."""
    clean_name = str(airline or "").strip()
    lower = clean_name.lower()
    for key, (first_cad, second_cad, url) in AIRLINE_CHECKED_BAG_FEES.items():
        if key in lower:
            return _convert_cad(first_cad, currency), _convert_cad(second_cad, currency), url, "airline_table"

    cache_key = (lower, str(currency or "CAD").upper())
    if cache_key in bag_cache:
        return bag_cache[cache_key]

    default_first = _convert_cad(50.0, currency)
    default_second = _convert_cad(70.0, currency)
    fallback_url = f"https://www.google.com/search?q={requests.utils.quote(clean_name + ' checked bag fee')}"
    api_key = os.environ.get("SERPAPI_KEY")
    if clean_name and api_key:
        try:
            resp = requests.get(
                "https://serpapi.com/search",
                params={"engine": "google", "q": f"{clean_name} first checked bag fee {currency}", "hl": "en", "num": 4, "api_key": api_key},
                timeout=20,
            )
            resp.raise_for_status()
            data = resp.json()
            prices: list[float] = []
            best_url = fallback_url
            for item in data.get("organic_results") or []:
                if not isinstance(item, dict):
                    continue
                text = " ".join(str(item.get(k) or "") for k in ("title", "snippet"))
                found = [p for p in _extract_prices_from_text(text) if 15 <= p <= 200]
                if found:
                    prices.extend(found)
                    if best_url == fallback_url and isinstance(item.get("link"), str):
                        best_url = item["link"]
            if prices:
                first_est = round(statistics.median(prices))
                second_est = round(first_est * 1.4)
                res = (float(first_est), float(second_est), best_url, "web_search")
                bag_cache[cache_key] = res
                return res
        except Exception as e:
            print(f"[Warn] Bag fee lookup failed for '{clean_name}': {type(e).__name__}: {e}")

    res = (float(default_first), float(default_second), fallback_url, "default_estimate")
    bag_cache[cache_key] = res
    return res


def estimate_checked_bag_fees(
    route: dict,
    top_offers: Optional[list[dict]],
    currency: str = "CAD",
    bag_cache: Optional[dict] = None,
) -> Optional[dict]:
    """Compute per-direction or per-leg checked bag fee estimate from the fetched flight's airline."""
    legs = route.get("legs")
    is_multi = isinstance(legs, list) and len(legs) > 0
    is_round_trip = (not is_multi) and bool(
        route.get("return_date") or (route.get("depart_date_end") and (route.get("trip_days") or 0) > 0)
    )

    leg_bags: list[int] = []
    if is_multi:
        leg_bags = [max(0, min(2, int(l.get("checked_bags") or 0))) for l in legs]
        if sum(leg_bags) == 0:
            # Fallback to route-level outbound/return if per-leg counts are unset
            ob = max(0, min(2, int(route.get("checked_bags_outbound") or route.get("checked_bags") or 0)))
            rb = max(0, min(2, int(route.get("checked_bags_return") or route.get("checked_bags") or 0)))
            if ob > 0 or rb > 0:
                leg_bags[0] = ob
                if len(leg_bags) > 1:
                    leg_bags[-1] = rb
        outbound_bags = leg_bags[0] if leg_bags else 0
        return_bags = leg_bags[-1] if len(leg_bags) > 1 else 0
        bag_counts = leg_bags
    else:
        fallback_all = int(route.get("checked_bags") or 0)
        ob_raw = route.get("checked_bags_outbound")
        rb_raw = route.get("checked_bags_return")
        outbound_bags = max(0, min(2, int(ob_raw if ob_raw is not None else fallback_all)))
        return_bags = max(0, min(2, int(rb_raw if rb_raw is not None else fallback_all))) if is_round_trip else 0
        bag_counts = [outbound_bags] + ([return_bags] if is_round_trip else [])

    if sum(bag_counts) == 0:
        return None

    primary_airline = ""
    included_in_fare = False
    if isinstance(top_offers, list) and top_offers:
        first_offer = top_offers[0] or {}
        airlines = first_offer.get("airlines") or []
        if airlines:
            primary_airline = str(airlines[0])
        exts = " ".join(str(x).lower() for x in (first_offer.get("extensions") or []))
        if "checked bag included" in exts or "1st checked bag free" in exts or "free checked bag" in exts:
            included_in_fare = True

    first_fee, second_fee, policy_url, source = _lookup_airline_bag_fee(
        primary_airline, currency, bag_cache if bag_cache is not None else {}
    )
    if included_in_fare:
        first_fee = 0.0
        source = "google_flights_included"

    total_fee = 0.0
    for count in bag_counts:
        if count == 1:
            total_fee += first_fee
        elif count >= 2:
            total_fee += first_fee + second_fee

    return {
        "airline": primary_airline or "Airline",
        "first_bag_fee": round(first_fee),
        "second_bag_fee": round(second_fee),
        "outbound_bags": outbound_bags,
        "return_bags": return_bags,
        "leg_bags": leg_bags if is_multi else None,
        "total_fee": round(total_fee),
        "included_in_fare": included_in_fare or (first_fee == 0.0 and all(c <= 1 for c in bag_counts)),
        "currency": str(currency or "CAD").upper(),
        "policy_url": policy_url,
        "source": source,
    }


def resolve_extra_legs(route: dict, currency: str, cache: dict) -> list[dict]:
    raw_extras = route.get("extra_legs")
    if not isinstance(raw_extras, list) or not raw_extras:
        return []
    return [estimate_extra_leg(leg, currency, cache) for leg in raw_extras if isinstance(leg, dict)]


def format_alert_footer(quote: FlightQuote, extra_estimates: Optional[list[dict]] = None, currency: str = "CAD") -> str:
    lines = []
    details = quote.details or {}
    best_dates = details.get("best_dates") or []
    offers = details.get("top_offers") or []
    if best_dates:
        top_date = best_dates[0]
        date_str = f"{top_date['depart']} -> {top_date['return']}" if top_date.get("return") else f"{top_date['depart']} (One-way)"
        lines.append(f"Cheapest dates in range: {date_str}")
    elif offers:
        top = offers[0]
        airlines = ", ".join(top.get("airlines") or []) or "Flight"
        stops = top.get("stops", 0)
        stops_str = "Nonstop" if stops == 0 else ("1 stop" if stops == 1 else f"{stops} stops")
        lines.append(f"Cheapest option: {airlines} ({stops_str})")

    if extra_estimates:
        extra_total = sum(e["price"] for e in extra_estimates if isinstance(e.get("price"), (int, float)) and e["price"] > 0)
        if extra_total > 0:
            total_trip = quote.lowest_price + extra_total
            parts = ", ".join(
                f"{e['label']} (~{e['price']:.0f})" if e.get("estimated") else f"{e['label']} ({e['price']:.0f})"
                for e in extra_estimates
                if isinstance(e.get("price"), (int, float)) and e["price"] > 0
            )
            lines.append(f"Extra transport: {parts}")
            lines.append(f"Estimated total trip: {total_trip:.0f} {currency}")

    url = details.get("google_flights_url")
    if url:
        lines.append(f"Book on Google Flights: {url}")
    return ("\n".join(lines) + "\n") if lines else ""


def evaluate_alert(
    route: dict,
    quote: FlightQuote,
    past_prices: list[float],
    currency: str,
    min_points: int,
    fallback_discount_pct: float = 10.0,
    extra_estimates: Optional[list[dict]] = None,
) -> Optional[str]:
    if route.get("is_paused"):
        return None

    name = route["name"]
    price = quote.lowest_price
    route_currency = route.get("currency", currency)
    footer = format_alert_footer(quote, extra_estimates=extra_estimates, currency=route_currency)

    if route.get("legs"):
        dates = " -> ".join(leg["depart_date"] for leg in route["legs"])
    elif route.get("depart_date_end"):
        trip_days = route.get("trip_days")
        trip_days_max = route.get("trip_days_max")
        if isinstance(trip_days, (int, float)) and int(trip_days) > 0:
            if isinstance(trip_days_max, (int, float)) and int(trip_days_max) > int(trip_days):
                trip_label = f"{int(trip_days)}-{int(trip_days_max)}-day round trip"
            else:
                trip_label = f"{int(trip_days)}-day round trip"
        else:
            trip_label = "One-way"
        dates = f"{route['depart_date']} to {route['depart_date_end']} ({trip_label})"
    else:
        dates = f"{route['depart_date']} -> {route.get('return_date', 'One-way')}"

    raw_booked = route.get("booked_price")
    booked_price = float(raw_booked) if isinstance(raw_booked, (int, float)) and not isinstance(raw_booked, bool) and raw_booked > 0 else None
    if booked_price is not None:
        print(f"[Info] {name}: {price:.0f} {route_currency} vs booked price {booked_price:.0f}")
        if price < booked_price:
            savings = booked_price - price
            return (
                f"Route: {name}\n"
                f"Current fare: {price:.0f} {route_currency}\n"
                f"Trigger: Dropped {savings:.0f} {route_currency} below your booked price ({booked_price:.0f} {route_currency}) — check for airline flight credit!\n"
                f"Travel dates: {dates}\n"
                f"{footer}"
            )
        return None

    if len(past_prices) >= min_points:
        mean = statistics.mean(past_prices)
        sd = statistics.stdev(past_prices)
        threshold = mean - 2 * sd
        print(
            f"[Info] {name}: {price:.0f} {route_currency} vs 2-SD threshold {threshold:.0f} "
            f"(mean={mean:.0f}, sd={sd:.0f}, n={len(past_prices)})"
        )
        if price < threshold:
            return (
                f"Route: {name}\n"
                f"Current fare: {price:.0f} {route_currency}\n"
                f"Trigger: Statistically low fare (below Mean {mean:.0f} - 2 SD = {threshold:.0f})\n"
                f"Travel dates: {dates}\n"
                f"{footer}"
            )
        return None

    raw_manual = route.get("fallback_target_price")
    manual_target = float(raw_manual) if isinstance(raw_manual, (int, float)) and raw_manual > 0 else None

    if manual_target is not None:
        print(f"[Info] {name}: {price:.0f} {route_currency} vs manual target {manual_target:.0f}")
        if price <= manual_target:
            return (
                f"Route: {name}\n"
                f"Current fare: {price:.0f} {route_currency}\n"
                f"Trigger: At or below your manual target {manual_target:.0f} {route_currency}\n"
                f"Travel dates: {dates}\n"
                f"{footer}"
            )
        return None

    if quote.typical_low is not None:
        target = quote.typical_low
        range_label = (
            f"{quote.typical_low:.0f}-{quote.typical_high:.0f}"
            if quote.typical_high is not None
            else f"{quote.typical_low:.0f}"
        )
        print(
            f"[Info] {name}: {price:.0f} {route_currency} vs Google Flights typical low {target:.0f} "
            f"(typical range: {range_label})"
        )
        if price <= target:
            return (
                f"Route: {name}\n"
                f"Current fare: {price:.0f} {route_currency}\n"
                f"Trigger: At or below Google Flights typical low {target:.0f} {route_currency} (typical range {range_label})\n"
                f"Travel dates: {dates}\n"
                f"{footer}"
            )
        return None

    if past_prices:
        avg_price = statistics.mean(past_prices)
        target = avg_price * (1.0 - fallback_discount_pct / 100.0)
        print(
            f"[Info] {name}: {price:.0f} {route_currency} vs auto target {target:.0f} "
            f"({fallback_discount_pct:g}% below avg {avg_price:.0f} from {len(past_prices)} check(s))"
        )
        if price <= target:
            return (
                f"Route: {name}\n"
                f"Current fare: {price:.0f} {route_currency}\n"
                f"Trigger: At or below auto target {target:.0f} {route_currency} ({fallback_discount_pct:g}% below avg {avg_price:.0f})\n"
                f"Travel dates: {dates}\n"
                f"{footer}"
            )
        return None

    print(f"[Info] {name}: recorded baseline price {price:.0f} {route_currency} (1/{min_points} checks collected)")
    return None


def build_route_key(route: dict, currency: str = "CAD") -> str:
    curr = str(route.get("currency") or currency or "CAD").strip().upper()
    raw_ms = route.get("max_stops")
    stops_suffix = (
        f"|S{int(raw_ms)}"
        if isinstance(raw_ms, (int, float)) and not isinstance(raw_ms, bool) and int(raw_ms) in (0, 1, 2)
        else ""
    )
    raw_bags = route.get("carry_on_bags")
    bags_suffix = (
        f"|B{int(raw_bags)}"
        if isinstance(raw_bags, (int, float)) and not isinstance(raw_bags, bool) and int(raw_bags) in (1, 2)
        else ""
    )
    class_param = _serpapi_travel_class_param(route)
    class_suffix = f"|C{class_param}" if class_param else ""
    adults_param = _serpapi_adults_param(route)
    adults_suffix = f"|A{adults_param}" if adults_param else ""
    inc_air = _normalize_airline_codes(route.get("include_airlines"))
    exc_air = "" if inc_air else _normalize_airline_codes(route.get("exclude_airlines"))
    air_suffix = f"|IN={inc_air}" if inc_air else (f"|EX={exc_air}" if exc_air else "")
    dur_param = _serpapi_max_duration_param(route)
    dur_suffix = f"|D{dur_param}" if dur_param else ""
    time_param = _serpapi_outbound_times_param(route)
    time_suffix = f"|T{time_param}" if time_param else ""
    filter_suffix = f"{stops_suffix}{bags_suffix}{class_suffix}{adults_suffix}{air_suffix}{dur_suffix}{time_suffix}"

    if route.get("legs"):
        parts = []
        for leg in route["legs"]:
            orig = ",".join(normalize_airports(leg.get("origin")))
            dest = ",".join(normalize_airports(leg.get("destination")))
            depart = str(leg.get("depart_date") or "").strip()
            parts.append(f"{orig}-{dest}@{depart}")
        return f"MULTI|{';'.join(parts)}|{curr}{filter_suffix}"

    orig = ",".join(normalize_airports(route.get("origin")))
    dest = ",".join(normalize_airports(route.get("destination")))
    depart = str(route.get("depart_date") or "").strip()
    depart_end = str(route.get("depart_date_end") or "").strip()
    if depart_end:
        trip_days = route.get("trip_days")
        trip_days_max = route.get("trip_days_max")
        if isinstance(trip_days, (int, float)) and int(trip_days) > 0:
            if isinstance(trip_days_max, (int, float)) and int(trip_days_max) > int(trip_days):
                len_part = f"{int(trip_days)}-{int(trip_days_max)}D"
            else:
                len_part = f"{int(trip_days)}D"
        else:
            len_part = "ONEWAY"
        return f"RANGE|{orig}|{dest}|{depart}..{depart_end}|{len_part}|{curr}{filter_suffix}"

    ret = str(route.get("return_date") or "").strip() or "ONEWAY"
    return f"SIMPLE|{orig}|{dest}|{depart}|{ret}|{curr}{filter_suffix}"


class SupabaseRestClient:
    def __init__(self, url: str, service_role_key: str):
        self.base_url = url.rstrip("/") + "/rest/v1"
        self.headers = {
            "apikey": service_role_key,
            "Content-Type": "application/json",
        }
        if not service_role_key.startswith("sb_"):
            self.headers["Authorization"] = f"Bearer {service_role_key}"

    def select(self, table: str, params: Optional[dict] = None) -> list[dict]:
        resp = requests.get(
            f"{self.base_url}/{table}",
            headers={**self.headers, "Range": "0-9999"},
            params=params or {},
            timeout=30,
        )
        resp.raise_for_status()
        return resp.json()

    def insert(self, table: str, payload: dict):
        resp = requests.post(
            f"{self.base_url}/{table}",
            headers={**self.headers, "Prefer": "return=minimal"},
            json=payload,
            timeout=30,
        )
        resp.raise_for_status()


def _build_alert_html(subject: str, body: str) -> str:
    blocks = [b.strip() for b in body.split("\n---\n") if b.strip()]
    cards_html = []
    for block in blocks:
        lines_html = []
        for line in block.splitlines():
            line = line.strip()
            if not line:
                continue
            if line.startswith("Book on Google Flights: "):
                url = line.split("Book on Google Flights: ", 1)[1].strip()
                lines_html.append(
                    f'<div style="margin-top:10px;"><a href="{html_lib.escape(url)}" style="color:#38bdf8;font-weight:600;text-decoration:none;">View on Google Flights ↗</a></div>'
                )
            elif ": " in line:
                k, v = line.split(": ", 1)
                val_style = "color:#34d399;font-weight:700;font-size:15px;" if k == "Current fare" else "color:#f8fafc;"
                lines_html.append(
                    f'<div style="margin:4px 0;"><span style="color:#94a3b8;">{html_lib.escape(k)}:</span> <span style="{val_style}">{html_lib.escape(v)}</span></div>'
                )
            else:
                lines_html.append(f'<div style="margin:4px 0;color:#cbd5e1;">{html_lib.escape(line)}</div>')
        cards_html.append(
            '<div style="background:#0d1526;border:1px solid rgba(148,163,184,0.18);border-radius:12px;padding:16px 18px;margin-bottom:14px;font-size:14px;line-height:1.55;">'
            + "".join(lines_html)
            + "</div>"
        )

    return (
        '<div style="background:#080d1a;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;color:#f8fafc;">'
        '<div style="max-width:560px;margin:0 auto;background:#111b2e;border:1px solid rgba(148,163,184,0.2);border-radius:16px;padding:28px;">'
        '<div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;">'
        '<img src="https://flyfarescout.com/icon-512.png" alt="Fare Scout" width="32" height="32" style="border-radius:8px;vertical-align:middle;" />'
        '<span style="font-size:18px;font-weight:700;color:#f8fafc;">Fare Scout</span>'
        "</div>"
        f'<div style="font-size:16px;font-weight:600;color:#e2e8f0;margin-bottom:6px;">{html_lib.escape(subject)}</div>'
        '<p style="margin:0 0 18px;color:#94a3b8;font-size:13px;">One or more of your tracked itineraries dropped to or below your alert threshold:</p>'
        + "".join(cards_html)
        + '<a href="https://flyfarescout.com" style="display:inline-block;margin-top:6px;padding:12px 22px;background:#38bdf8;color:#08101f;font-weight:700;font-size:14px;text-decoration:none;border-radius:10px;">Open Fare Scout Dashboard →</a>'
        '<p style="margin:22px 0 0;padding-top:16px;border-top:1px solid rgba(148,163,184,0.14);color:#64748b;font-size:12px;line-height:1.5;">'
        'Manage or pause your route alerts anytime at <a href="https://flyfarescout.com" style="color:#38bdf8;text-decoration:none;">flyfarescout.com</a> · '
        'Questions? Contact <a href="mailto:support@flyfarescout.com" style="color:#38bdf8;text-decoration:none;">support@flyfarescout.com</a>.'
        "</p></div></div>"
    )


def send_email(subject: str, body: str, recipient: Optional[str] = None):
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    if resend_key:
        target_recipient = recipient or os.environ.get("ALERT_EMAIL") or os.environ.get("GMAIL_USER", "")
        if not target_recipient:
            raise ValueError("Missing alert recipient email")
        from_addr = os.environ.get("RESEND_FROM", "Fare Scout Alerts <alerts@flyfarescout.com>").strip()
        resp = requests.post(
            "https://api.resend.com/emails",
            headers={
                "Authorization": f"Bearer {resend_key}",
                "Content-Type": "application/json",
            },
            json={
                "from": from_addr,
                "to": [target_recipient],
                "reply_to": "support@flyfarescout.com",
                "subject": subject,
                "text": f"{body}\n\nOpen dashboard: https://flyfarescout.com",
                "html": _build_alert_html(subject, body),
            },
            timeout=20,
        )
        resp.raise_for_status()
        return

    sender = os.environ["GMAIL_USER"]
    password = os.environ["GMAIL_APP_PASSWORD"]
    target_recipient = recipient or os.environ.get("ALERT_EMAIL", sender)

    msg = MIMEText(body, "plain", "utf-8")
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = target_recipient

    with smtplib.SMTP_SSL("smtp.gmail.com", 465) as server:
        server.login(sender, password)
        server.sendmail(sender, [target_recipient], msg.as_string())


def send_telegram(chat_id: str, text: str):
    bot_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    if not bot_token:
        print("[Warn] Skipping Telegram alert: missing TELEGRAM_BOT_TOKEN secret")
        return
    resp = requests.post(
        f"https://api.telegram.org/bot{bot_token}/sendMessage",
        json={
            "chat_id": str(chat_id).strip(),
            "text": text[:4096],
            "disable_web_page_preview": True,
        },
        timeout=20,
    )
    resp.raise_for_status()


def dispatch_user_alerts(user_settings: dict, user_alerts: list[str]):
    count = len(user_alerts)
    subject = (
        "Fare Scout Price Drop Alert — 1 Route Below Target"
        if count == 1
        else f"Fare Scout Price Drop Alert — {count} Routes Below Target"
    )
    body = "\n---\n".join(user_alerts)
    chat_message = f"{subject}\n\n{body}"

    alert_email = str(user_settings.get("alert_email") or "").strip()
    can_email = bool(os.environ.get("RESEND_API_KEY", "").strip()) or bool(
        os.environ.get("GMAIL_USER") and os.environ.get("GMAIL_APP_PASSWORD")
    )
    if alert_email and can_email:
        try:
            send_email(subject=subject, body=body, recipient=alert_email)
            print(f"Alert email sent to {alert_email} ({len(user_alerts)} route(s))!")
        except Exception as e:
            print(f"[Error] Failed to send email to {alert_email}: {type(e).__name__}: {e}")

    telegram_chat_id = str(user_settings.get("telegram_chat_id") or "").strip()
    if telegram_chat_id:
        try:
            send_telegram(telegram_chat_id, chat_message)
            print(f"Telegram alert sent to chat {telegram_chat_id} ({len(user_alerts)} route(s))!")
        except Exception as e:
            print(f"[Error] Failed to send Telegram to {telegram_chat_id}: {type(e).__name__}: {e}")


POPULAR_BENCHMARK_ROUTES: list[tuple[str, str]] = [
    ("YYZ", "NRT"),  # Toronto -> Tokyo
    ("YYZ", "LHR"),  # Toronto -> London
    ("YYZ", "CDG"),  # Toronto -> Paris
    ("YYZ", "BCN"),  # Toronto -> Barcelona
    ("YYZ", "FCO"),  # Toronto -> Rome
    ("YYZ", "ICN"),  # Toronto -> Seoul
    ("YVR", "NRT"),  # Vancouver -> Tokyo
    ("YVR", "LHR"),  # Vancouver -> London
    ("YUL", "CDG"),  # Montreal -> Paris
    ("JFK", "LHR"),  # New York -> London
    ("JFK", "NRT"),  # New York -> Tokyo
    ("LAX", "NRT"),  # Los Angeles -> Tokyo
]


def _parse_travelpayouts_offers(data: dict) -> list[dict]:
    """Parse Travelpayouts /aviasales/v3/prices_for_dates response into sorted best_dates."""
    items = data.get("data") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return []
    offers = []
    for item in items:
        if not isinstance(item, dict):
            continue
        price = item.get("price")
        dep = str(item.get("departure_at") or "")[:10]
        ret = str(item.get("return_at") or "")[:10]
        if isinstance(price, (int, float)) and price > 0 and len(dep) == 10:
            offers.append({
                "depart": dep,
                "return": ret if len(ret) == 10 else None,
                "price": float(price),
                "airline": str(item.get("airline") or ""),
                "transfers": int(item.get("transfers") or 0),
                "low_price": False,
            })
    offers.sort(key=lambda x: x["price"])
    if offers:
        offers[0]["low_price"] = True
    return offers[:5]


def seed_popular_routes_via_travelpayouts(client: SupabaseRestClient, currency: str = "CAD"):
    """Seed popular global routes daily into anonymous price_history using Travelpayouts free API (0 SerpApi credits)."""
    token = (os.environ.get("TRAVELPAYOUTS_API_TOKEN") or "").strip()
    if not token:
        return

    now = datetime.now(timezone.utc)
    # Target a rolling 2-month-ahead calendar month so benchmark dates stay in the future
    target_dt = now + timedelta(days=60)
    ym = target_dt.strftime("%Y-%m")
    win_start = f"{ym}-01"
    # Last day of that month
    next_month = (target_dt.replace(day=28) + timedelta(days=4)).replace(day=1)
    win_end = (next_month - timedelta(days=1)).strftime("%Y-%m-%d")
    curr = str(currency or "CAD").upper()

    recent_keys: set[str] = set()
    cutoff_iso = (now - timedelta(hours=20)).isoformat()
    try:
        recent_rows = client.select(
            "price_history",
            {"select": "route_key,checked_at", "checked_at": f"gte.{cutoff_iso}"},
        )
        recent_keys = {str(r.get("route_key") or "") for r in recent_rows}
    except Exception as e:
        print(f"[Warn] Could not check recent benchmark history: {e}")

    seeded = 0
    for orig, dest in POPULAR_BENCHMARK_ROUTES:
        route_key = f"RANGE|{orig}|{dest}|{win_start}..{win_end}|10D|{curr}"
        if route_key in recent_keys:
            continue
        try:
            resp = requests.get(
                "https://api.travelpayouts.com/aviasales/v3/prices_for_dates",
                params={
                    "origin": orig,
                    "destination": dest,
                    "departure_at": ym,
                    "currency": curr.lower(),
                    "sorting": "price",
                    "direct": "false",
                    "one_way": "false",
                    "limit": 5,
                    "token": token,
                },
                timeout=20,
            )
            resp.raise_for_status()
            offers = _parse_travelpayouts_offers(resp.json())
            if not offers:
                continue
            lowest = offers[0]["price"]
            client.insert("price_history", {
                "route_key": route_key,
                "price": lowest,
                "details": {
                    "source": "travelpayouts",
                    "best_dates": [
                        {"depart": o["depart"], "return": o["return"], "price": o["price"], "low_price": o["low_price"]}
                        for o in offers[:3]
                    ],
                },
            })
            seeded += 1
        except Exception as e:
            print(f"[Warn] Travelpayouts seed failed for {orig}->{dest}: {type(e).__name__}: {e}")

    if seeded:
        print(f"[Info] Seeded {seeded} popular benchmark route(s) via Travelpayouts free API.")


def _parse_iso_dt(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    raw = str(value).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def get_serpapi_searches_left() -> Optional[int]:
    """Query SerpApi's free /account.json endpoint (0 credits) for remaining monthly searches."""
    api_key = os.environ.get("SERPAPI_KEY", "").strip()
    if not api_key:
        return None
    try:
        resp = requests.get("https://serpapi.com/account.json", params={"api_key": api_key}, timeout=15)
        resp.raise_for_status()
        data = resp.json()
        for field in ("total_searches_left", "plan_searches_left"):
            val = data.get(field)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                return max(0, int(val))
    except Exception as e:
        print(f"[Warn] Could not check SerpApi account quota: {type(e).__name__}: {e}")
    return None


def compute_min_check_interval_hours(
    searches_left: Optional[int],
    active_route_keys: int,
    now: Optional[datetime] = None,
) -> Optional[int]:
    """
    Determine minimum hours between checks per route_key so monthly SerpApi quota lasts the month.
    Returns:
      - None: quota exhausted (0 left) -> skip all SerpApi flight fetches
      - 0: plenty of quota for normal scheduled frequency
      - 20..72: auto-throttle interval in hours (e.g. 20h = ~1x/day, 44h = ~every 2 days)
    """
    if searches_left is None:
        return 0
    if searches_left <= 0:
        return None

    ref = now or datetime.now(timezone.utc)
    next_month = (ref.replace(day=28) + timedelta(days=4)).replace(day=1)
    last_day = (next_month - timedelta(days=1)).day
    days_left = max(1, last_day - ref.day + 1)
    keys = max(1, int(active_route_keys))

    needed_twice_daily = keys * 2 * days_left
    needed_once_daily = keys * 1 * days_left

    if searches_left >= needed_twice_daily + 15:
        return 0
    if searches_left >= needed_once_daily:
        return 20
    # Stretch tight remaining credits across the rest of the month (up to 72h interval)
    ratio = needed_once_daily / max(1, searches_left)
    return min(72, max(24, int(round(24 * ratio))))


def _reuse_cached_extra_legs(
    configured_route: dict,
    cached_details: Optional[dict],
    cached_at: Optional[datetime],
    now: datetime,
) -> Optional[list[dict]]:
    """Reuse extra_estimates from price_history.details if <14 days old and legs match (saves SerpApi credits)."""
    raw_extras = configured_route.get("extra_legs")
    if not isinstance(raw_extras, list) or not raw_extras:
        return []
    if not isinstance(cached_details, dict) or not cached_at:
        return None
    if (now - cached_at) > timedelta(days=14):
        return None
    prev_list = cached_details.get("extra_estimates")
    if not isinstance(prev_list, list) or len(prev_list) != len(raw_extras):
        return None
    for cfg, prev in zip(raw_extras, prev_list):
        if not isinstance(cfg, dict) or not isinstance(prev, dict):
            return None
        # If user added a manual price override, recompute cleanly (costs 0 SerpApi credits)
        if isinstance(cfg.get("price"), (int, float)) and cfg["price"] > 0:
            return None
        if (
            str(cfg.get("from") or "").strip().lower() != str(prev.get("from") or "").strip().lower()
            or str(cfg.get("to") or "").strip().lower() != str(prev.get("to") or "").strip().lower()
            or str(cfg.get("mode") or "train").strip().lower() != str(prev.get("mode") or "train").strip().lower()
            or bool(cfg.get("round_trip", True)) != bool(prev.get("round_trip", True))
            or not (isinstance(prev.get("price"), (int, float)) and prev["price"] > 0)
        ):
            return None
    return prev_list


def run_supabase_mode(supabase_url: str, service_role_key: str):
    client = SupabaseRestClient(supabase_url, service_role_key)
    settings_rows = client.select("user_settings", {"select": "*"})
    route_rows = client.select("routes", {"select": "*", "order": "created_at.asc"})

    if not route_rows:
        print("No routes configured in Supabase.")
        return

    settings_by_user = {row["user_id"]: row for row in settings_rows}
    history_rows = client.select(
        "price_history",
        {"select": "route_key,price,checked_at,details", "order": "checked_at.asc"},
    )
    history_by_key: dict[str, list[float]] = {}
    last_checked_by_key: dict[str, datetime] = {}
    last_details_by_key: dict[str, dict] = {}
    bag_cache: dict = {}
    now_utc = datetime.now(timezone.utc)

    for row in history_rows:
        try:
            rk = row["route_key"]
            history_by_key.setdefault(rk, []).append(float(row["price"]))
            dt = _parse_iso_dt(row.get("checked_at"))
            if dt is not None:
                last_checked_by_key[rk] = dt
            det = row.get("details")
            if isinstance(det, dict):
                last_details_by_key[rk] = det
                # Pre-warm bag_cache from recent (<14d) baggage_estimate to avoid repeat web lookups
                bag_est = det.get("baggage_estimate")
                if (
                    isinstance(bag_est, dict)
                    and dt is not None
                    and (now_utc - dt) <= timedelta(days=14)
                    and bag_est.get("airline")
                    and bag_est.get("currency")
                    and isinstance(bag_est.get("first_bag_fee"), (int, float))
                ):
                    bkey = (str(bag_est["airline"]).strip().lower(), str(bag_est["currency"]).strip().upper())
                    bag_cache[bkey] = (
                        float(bag_est["first_bag_fee"]),
                        float(bag_est.get("second_bag_fee") or bag_est["first_bag_fee"]),
                        str(bag_est.get("policy_url") or ""),
                        "cached_history",
                    )
        except (KeyError, ValueError, TypeError):
            continue

    # Count unique active route_keys for quota-aware throttling
    active_key_set: set[str] = set()
    for configured_route in route_rows:
        if configured_route.get("is_paused") or is_route_expired(configured_route):
            continue
        u_settings = settings_by_user.get(configured_route.get("user_id")) or {}
        curr = u_settings.get("currency") or "CAD"
        for r in expand_routes(configured_route):
            active_key_set.add(build_route_key(r, curr))

    searches_left = get_serpapi_searches_left()
    min_interval_hours = compute_min_check_interval_hours(searches_left, len(active_key_set), now=now_utc)
    if searches_left is not None:
        if min_interval_hours is None:
            print(
                f"[Warn] SerpApi quota exhausted (0 searches left for {len(active_key_set)} active route(s)); "
                "skipping flight fetches until quota resets."
            )
            seed_popular_routes_via_travelpayouts(client, currency="CAD")
            return
        print(
            f"[Info] SerpApi quota: {searches_left} left, {len(active_key_set)} active route(s) -> "
            f"min check interval: {min_interval_hours}h"
        )

    quote_cache: dict[str, Optional[FlightQuote]] = {}
    extra_cache: dict = {}
    alerts_by_user: dict[str, list[str]] = {}

    for configured_route in route_rows:
        if configured_route.get("is_paused"):
            print(f"[Info] Skipping paused route '{configured_route.get('name')}'")
            continue
        if is_route_expired(configured_route):
            print(f"[Info] Skipping past-date route '{configured_route.get('name')}'")
            continue

        user_id = configured_route.get("user_id")
        user_settings = settings_by_user.get(user_id) or {
            "user_id": user_id,
            "currency": "CAD",
            "min_data_points_for_sd": 14,
            "fallback_discount_pct": 10,
        }
        if user_id not in settings_by_user:
            print(f"[Warn] Route '{configured_route.get('name')}' has no user_settings; tracking with default CAD settings")
            settings_by_user[user_id] = user_settings

        currency = user_settings.get("currency") or "CAD"
        min_points = max(2, int(user_settings.get("min_data_points_for_sd") or 14))
        fallback_discount_pct = float(user_settings.get("fallback_discount_pct") or 10)
        extra_estimates: Optional[list[dict]] = None

        for route in expand_routes(configured_route):
            route_key = build_route_key(route, currency)
            past_prices = history_by_key.get(route_key, [])

            # Quota auto-throttle: skip if checked recently within min_interval_hours
            last_dt = last_checked_by_key.get(route_key)
            if (
                min_interval_hours
                and min_interval_hours > 0
                and last_dt is not None
                and (now_utc - last_dt) < timedelta(hours=min_interval_hours)
            ):
                hours_ago = (now_utc - last_dt).total_seconds() / 3600.0
                print(
                    f"[Info] Quota-throttling '{route.get('name')}': checked {hours_ago:.1f}h ago "
                    f"(min interval {min_interval_hours}h)"
                )
                continue

            if extra_estimates is None:
                reused = _reuse_cached_extra_legs(
                    configured_route,
                    last_details_by_key.get(route_key),
                    last_dt,
                    now_utc,
                )
                if reused is not None:
                    extra_estimates = reused
                else:
                    extra_estimates = resolve_extra_legs(configured_route, currency, extra_cache)

            if route_key not in quote_cache:
                quote = fetch_lowest_price(route, currency=currency)
                quote_cache[route_key] = quote
                if quote is not None:
                    record = {"route_key": route_key, "price": quote.lowest_price}
                    if quote.typical_low is not None:
                        record["typical_low"] = quote.typical_low
                    details_payload = dict(quote.details or {})
                    if extra_estimates:
                        details_payload["extra_estimates"] = extra_estimates
                    bag_est = estimate_checked_bag_fees(
                        route, details_payload.get("top_offers"), currency=currency, bag_cache=bag_cache
                    )
                    if bag_est:
                        details_payload["baggage_estimate"] = bag_est
                    if details_payload:
                        record["details"] = details_payload
                    client.insert("price_history", record)

            quote = quote_cache[route_key]
            if quote is None:
                continue

            alert = evaluate_alert(
                route=route,
                quote=quote,
                past_prices=past_prices,
                currency=currency,
                min_points=min_points,
                fallback_discount_pct=fallback_discount_pct,
                extra_estimates=extra_estimates,
            )
            if alert:
                alerts_by_user.setdefault(user_id, []).append(alert)

    if alerts_by_user:
        for user_id, user_alerts in alerts_by_user.items():
            dispatch_user_alerts(settings_by_user[user_id], user_alerts)
    else:
        print("Checked all Supabase routes. No deals triggered.")

    seed_popular_routes_via_travelpayouts(client, currency="CAD")


def run_local_mode():
    with open(CONFIG_FILE, "r", encoding="utf-8") as f:
        config = json.load(f)

    currency = config.get("currency", "CAD")
    min_points = max(2, int(config.get("min_data_points_for_sd", 14)))
    fallback_discount_pct = float(config.get("fallback_discount_pct", 10))
    history = load_history()
    alerts = []

    for configured_route in config.get("routes", []):
        for route in expand_routes(configured_route):
            name = route["name"]
            quote = fetch_lowest_price(route, currency=currency)
            if quote is None:
                continue

            past_prices = list(history.get(name, []))
            append_history(name, quote.lowest_price, quote.typical_low)
            history.setdefault(name, []).append(quote.lowest_price)

            alert = evaluate_alert(
                route=route,
                quote=quote,
                past_prices=past_prices,
                currency=currency,
                min_points=min_points,
                fallback_discount_pct=fallback_discount_pct,
            )
            if alert:
                alerts.append(alert)

    if alerts:
        send_email(
            subject=f"✈️ Flight Price Alert ({len(alerts)} route(s) triggered)",
            body="\n---\n".join(alerts),
        )
        print("Alert email sent!")
    else:
        print("Checked all routes. No deals triggered.")


def run_test_email(recipient: str):
    sample_alert = (
        "Route: Toronto to Tokyo (Sample Test)\n"
        "Current fare: 920 CAD\n"
        "Trigger: At or below Google Flights typical low 950 CAD (typical range 950-1280)\n"
        "Travel dates: 2027-05-10 -> 2027-05-24\n"
        "Top reference flight: Air Canada · Nonstop · 13h 15m\n"
        "Book on Google Flights: https://www.google.com/travel/flights?hl=en&curr=CAD&q=Flights+from+YYZ+to+NRT+on+2027-05-10+returning+2027-05-24\n"
    )
    subject = "Fare Scout Price Drop Alert — 1 Route Below Target (Test)"
    send_email(subject=subject, body=sample_alert, recipient=recipient)
    print(f"[Info] Test alert email sent to {recipient}!")


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--test-email":
        run_test_email(sys.argv[2].strip())
        return
    supabase_url = os.environ.get("SUPABASE_URL", "").strip()
    supabase_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    if supabase_url and supabase_key:
        print("[Info] Running in Supabase multi-user mode")
        run_supabase_mode(supabase_url, supabase_key)
    else:
        print("[Info] Running in local config.json mode")
        run_local_mode()


if __name__ == "__main__":
    main()