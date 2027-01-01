import os
import tempfile
import tracker


def test_expand_routes():
    simple = {"name": "Toronto to Tokyo", "origin": "YYZ", "destination": "HND,NRT", "depart_date": "2027-04-10"}
    expanded = tracker.expand_routes(simple)
    assert len(expanded) == 2
    assert expanded[0]["name"] == "Toronto to Tokyo (YYZ-HND)"
    assert expanded[1]["name"] == "Toronto to Tokyo (YYZ-NRT)"

    multi = {"name": "Europe", "legs": [{"origin": "YYZ", "destination": "IST", "depart_date": "2027-08-29"}]}
    assert len(tracker.expand_routes(multi)) == 1


def test_build_route_key_variants():
    simple = {"origin": "YYZ", "destination": "BUD", "depart_date": "2027-06-01", "return_date": "2027-06-21"}
    assert tracker.build_route_key(simple, "CAD") == "SIMPLE|YYZ|BUD|2027-06-01|2027-06-21|CAD"

    nonstop = dict(simple, max_stops=0)
    assert tracker.build_route_key(nonstop, "CAD") == "SIMPLE|YYZ|BUD|2027-06-01|2027-06-21|CAD|S0"

    with_bag = dict(nonstop, carry_on_bags=1)
    assert tracker.build_route_key(with_bag, "CAD") == "SIMPLE|YYZ|BUD|2027-06-01|2027-06-21|CAD|S0|B1"

    zero_bag = dict(simple, carry_on_bags=0)
    assert tracker.build_route_key(zero_bag, "CAD") == "SIMPLE|YYZ|BUD|2027-06-01|2027-06-21|CAD"

    flex = {"origin": "YYZ", "destination": "YWG", "depart_date": "2027-10-29", "depart_date_end": "2027-11-26", "trip_days": 5, "max_stops": 1}
    assert tracker.build_route_key(flex, "CAD") == "RANGE|YYZ|YWG|2027-10-29..2027-11-26|5D|CAD|S1"

    multi = {
        "legs": [
            {"origin": "YYZ", "destination": "IST", "depart_date": "2027-08-29"},
            {"origin": "ATH", "destination": "YYZ", "depart_date": "2027-10-16"},
        ]
    }
    assert tracker.build_route_key(multi, "CAD") == "MULTI|YYZ-IST@2027-08-29;ATH-YYZ@2027-10-16|CAD"

    biz = dict(
        simple,
        travel_class=3,
        adults=2,
        include_airlines="STAR_ALLIANCE",
        max_duration=840,
        outbound_times="6,22",
    )
    assert tracker.build_route_key(biz, "CAD") == "SIMPLE|YYZ|BUD|2027-06-01|2027-06-21|CAD|C3|A2|IN=STAR_ALLIANCE|D840|T6,22"

    flex_range = dict(flex, trip_days_max=8)
    assert tracker.build_route_key(flex_range, "CAD") == "RANGE|YYZ|YWG|2027-10-29..2027-11-26|5-8D|CAD|S1"


def test_frequent_traveller_params_and_alerts():
    assert tracker._serpapi_travel_class_param({"travel_class": 1}) is None
    assert tracker._serpapi_travel_class_param({"travel_class": 3}) == "3"
    assert tracker._serpapi_adults_param({"adults": 1}) is None
    assert tracker._serpapi_adults_param({"adults": 2}) == "2"
    assert tracker._normalize_airline_codes("lh, ac, STAR_ALLIANCE") == "AC,LH,STAR_ALLIANCE"
    assert tracker._serpapi_max_duration_param({"max_duration": 720}) == "720"
    assert tracker._serpapi_outbound_times_param({"outbound_times": "6,22"}) == "6,22"
    assert tracker.is_route_expired({"depart_date": "2020-01-01"}, today_iso="2026-12-05") is True
    assert tracker.is_route_expired({"depart_date": "2027-06-01"}, today_iso="2026-12-05") is False

    # Paused route never alerts
    paused = {"name": "Paused", "origin": "YYZ", "destination": "NRT", "depart_date": "2027-06-01", "is_paused": True}
    assert tracker.evaluate_alert(paused, tracker.FlightQuote(400.0, typical_low=900.0), [], "CAD", 14, 10.0) is None

    # Booked route alerts only when fare drops below booked_price
    booked = {"name": "Booked", "origin": "YYZ", "destination": "NRT", "depart_date": "2027-06-01", "booked_price": 950}
    assert tracker.evaluate_alert(booked, tracker.FlightQuote(960.0), [], "CAD", 14, 10.0) is None
    credit_alert = tracker.evaluate_alert(booked, tracker.FlightQuote(880.0), [], "CAD", 14, 10.0)
    assert credit_alert is not None and "70 CAD below your booked price" in credit_alert


def test_quota_auto_throttle_and_caching():
    from datetime import datetime, timedelta, timezone

    now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)  # 10 days left (Dec 22..31)
    # 0 searches left -> None (skip fetches)
    assert tracker.compute_min_check_interval_hours(0, 6, now=now) is None
    # Plenty of quota (6*2*10 + 15 = 135) -> 0h (no throttle)
    assert tracker.compute_min_check_interval_hours(160, 6, now=now) == 0
    # Enough for 1x/day (6*1*10 = 60) -> 20h throttle
    assert tracker.compute_min_check_interval_hours(75, 6, now=now) == 20
    # Very tight (30 left vs 60 needed for 1x/day) -> ~48h stretch
    stretched = tracker.compute_min_check_interval_hours(30, 6, now=now)
    assert stretched is not None and 40 <= stretched <= 72

    # Extra-leg 14-day cache reuse
    cfg = {"extra_legs": [{"mode": "train", "from": "Winnipeg", "to": "Churchill", "round_trip": True}]}
    cached_det = {"extra_estimates": [{"mode": "train", "from": "Winnipeg", "to": "Churchill", "round_trip": True, "price": 540.0, "estimated": True}]}
    reused = tracker._reuse_cached_extra_legs(cfg, cached_det, now - timedelta(days=3), now)
    assert reused is not None and reused[0]["price"] == 540.0
    # Stale (>14d) -> None (re-estimate)
    assert tracker._reuse_cached_extra_legs(cfg, cached_det, now - timedelta(days=20), now) is None

    # Built-in bag table includes Iberia and Air China (0 SerpApi web calls)
    first_ib, _, _, src_ib = tracker._lookup_airline_bag_fee("Iberia", "CAD", {})
    assert src_ib == "airline_table" and first_ib == 95
    first_ca, _, _, src_ca = tracker._lookup_airline_bag_fee("Air China", "CAD", {})
    assert src_ca == "airline_table" and first_ca == 0


def test_serpapi_stops_param():
    assert tracker._serpapi_stops_param({}) is None
    assert tracker._serpapi_stops_param({"max_stops": 0}) == "1"
    assert tracker._serpapi_stops_param({"max_stops": 1}) == "2"
    assert tracker._serpapi_stops_param({"max_stops": 2}) == "3"


def test_serpapi_bags_param():
    assert tracker._serpapi_bags_param({}) is None
    assert tracker._serpapi_bags_param({"carry_on_bags": 0}) is None
    assert tracker._serpapi_bags_param({"carry_on_bags": 1}) == "1"
    assert tracker._serpapi_bags_param({"carry_on_bags": 2}) == "2"


def test_extract_price_insights():
    low, high, level = tracker.extract_price_insights({
        "price_insights": {"typical_price_range": [820, 1150], "price_level": "low"}
    })
    assert (low, high, level) == (820.0, 1150.0, "low")
    assert tracker.extract_price_insights({}) == (None, None, None)


def test_evaluate_alert_modes():
    route = {"name": "YYZ-BUD", "origin": "YYZ", "destination": "BUD", "depart_date": "2027-06-01", "return_date": "2027-06-21"}

    # Baseline check without typical_low -> no alert
    assert tracker.evaluate_alert(route, tracker.FlightQuote(1000.0), [], "CAD", 14, 10.0) is None

    # Google Flights typical_low trigger
    q_deal = tracker.FlightQuote(840.0, typical_low=850.0, typical_high=1100.0, price_level="low")
    alert = tracker.evaluate_alert(route, q_deal, [], "CAD", 14, 10.0)
    assert alert is not None and "Google Flights typical low 850" in alert

    # Running average fallback (-10% of 1000 = 900)
    assert tracker.evaluate_alert(route, tracker.FlightQuote(920.0), [1000.0, 1000.0], "CAD", 14, 10.0) is None
    alert_avg = tracker.evaluate_alert(route, tracker.FlightQuote(895.0), [1000.0, 1000.0], "CAD", 14, 10.0)
    assert alert_avg is not None and "10% below avg 1000" in alert_avg

    # Manual override + extra transport total in footer
    manual_route = dict(route, fallback_target_price=950)
    extras = [{"label": "Train: Winnipeg -> Churchill", "price": 540.0, "estimated": True}]
    alert_manual = tracker.evaluate_alert(
        manual_route, tracker.FlightQuote(940.0), [1000.0], "CAD", 14, 10.0, extra_estimates=extras
    )
    assert alert_manual is not None and "manual target 950" in alert_manual and "1480 CAD" in alert_manual

    # 2-SD mode once >= 14 points
    past_14 = [1000.0, 1020.0] * 7
    alert_sd = tracker.evaluate_alert(route, tracker.FlightQuote(950.0), past_14, "CAD", 14, 10.0)
    assert alert_sd is not None and "Mean" in alert_sd


def test_extract_prices_from_text():
    prices = tracker._extract_prices_from_text("VIA Rail tickets from Winnipeg to Churchill cost CA$265 to $390 CAD in 2027.")
    assert 265.0 in prices and 390.0 in prices and 2027.0 not in prices


def test_estimate_checked_bag_fees():
    # Round-trip with 0 outbound + 1 return on Air Canada -> only 1 one-way fee ($35 CAD)
    rt = {
        "origin": "YYZ", "destination": "YWG",
        "depart_date": "2027-11-01", "return_date": "2027-11-06",
        "checked_bags_outbound": 0, "checked_bags_return": 1,
    }
    offers_ac = [{"airlines": ["Air Canada"], "extensions": ["Checked bag for a fee"]}]
    est_ac = tracker.estimate_checked_bag_fees(rt, offers_ac, currency="CAD")
    assert est_ac is not None
    assert est_ac["airline"] == "Air Canada"
    assert est_ac["total_fee"] == 35
    assert est_ac["outbound_bags"] == 0 and est_ac["return_bags"] == 1

    # Turkish Airlines includes 1st checked bag -> $0
    offers_tk = [{"airlines": ["Turkish Airlines"], "extensions": []}]
    est_tk = tracker.estimate_checked_bag_fees(rt, offers_tk, currency="CAD")
    assert est_tk is not None and est_tk["total_fee"] == 0 and est_tk["included_in_fare"] is True

    # Multi-city with per-leg bags (0 on leg 1, 1 on leg 2)
    mc = {
        "legs": [
            {"origin": "YYZ", "destination": "IST", "depart_date": "2027-08-29", "checked_bags": 0},
            {"origin": "ATH", "destination": "YYZ", "depart_date": "2027-10-16", "checked_bags": 1},
        ]
    }
    est_mc = tracker.estimate_checked_bag_fees(mc, [{"airlines": ["Lufthansa"], "extensions": []}], currency="CAD")
    assert est_mc is not None and est_mc["total_fee"] == 100 and est_mc["leg_bags"] == [0, 1]


def test_parse_travelpayouts_offers():
    sample = {
        "success": True,
        "data": [
            {"price": 1150, "departure_at": "2027-02-10T08:00:00Z", "return_at": "2027-02-20T14:00:00Z", "airline": "AC", "transfers": 0},
            {"price": 940, "departure_at": "2027-02-04T09:00:00Z", "return_at": "2027-02-14T16:00:00Z", "airline": "JL", "transfers": 1},
        ],
    }
    offers = tracker._parse_travelpayouts_offers(sample)
    assert len(offers) == 2
    assert offers[0]["price"] == 940.0 and offers[0]["low_price"] is True
    assert offers[0]["depart"] == "2027-02-04" and offers[0]["return"] == "2027-02-14"
    assert len(tracker.POPULAR_BENCHMARK_ROUTES) >= 10


def test_legacy_history_upgrade():
    with tempfile.TemporaryDirectory() as tmp:
        hist_path = os.path.join(tmp, "history.csv")
        with open(hist_path, "w", encoding="utf-8", newline="") as f:
            f.write("timestamp,route,price\n2026-12-03T00:00:00+00:00,YYZ-BUD,979.0\n")
        orig = tracker.HISTORY_FILE
        try:
            tracker.HISTORY_FILE = hist_path
            tracker.append_history("YYZ-BUD", 910.0, 880.0)
            loaded = tracker.load_history()
            assert loaded["YYZ-BUD"] == [979.0, 910.0]
        finally:
            tracker.HISTORY_FILE = orig
