import csv
import json
import os
import smtplib
import statistics
from datetime import datetime, timezone
from email.mime.text import MIMEText
import requests

CONFIG_FILE = "config.json"
HISTORY_FILE = "history.csv"


def fetch_lowest_price(route: dict, currency: str = "CAD") -> float | None:
    api_key = os.environ.get("SERPAPI_KEY")
    if not api_key:
        print("[Error] Missing SERPAPI_KEY environment variable")
        return None

    params = {
        "engine": "google_flights",
        "departure_id": route["origin"],
        "arrival_id": route["destination"],
        "outbound_date": route["depart_date"],
        "currency": route.get("currency", currency),
        "hl": "en",
        "api_key": api_key,
    }

    if route.get("return_date"):
        params["return_date"] = route["return_date"]
        params["type"] = "1"  # Round trip
    else:
        params["type"] = "2"  # One way

    try:
        resp = requests.get("https://serpapi.com/search", params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        if data.get("error"):
            print(f"[Error] {route['name']}: SerpApi error: {data['error']}")
            return None

        candidates = []
        for group_key in ("best_flights", "other_flights"):
            for item in data.get(group_key, []):
                price = item.get("price")
                if isinstance(price, (int, float)) and price > 0:
                    candidates.append(float(price))

        print(f"[Debug] {route['name']}: found {len(candidates)} priced itineraries")
        return min(candidates) if candidates else None
    except Exception as e:
        print(f"[Error] {route['name']}: {type(e).__name__}: {e}")
        return None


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


def append_history(route_name: str, price: float):
    file_exists = os.path.exists(HISTORY_FILE)
    with open(HISTORY_FILE, mode="a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow(["timestamp", "route", "price"])
        writer.writerow([datetime.now(timezone.utc).isoformat(), route_name, price])


def send_email(subject: str, body: str):
    sender = os.environ["GMAIL_USER"]
    password = os.environ["GMAIL_APP_PASSWORD"]
    recipient = os.environ.get("ALERT_EMAIL", sender)

    msg = MIMEText(body, "plain", "utf-8")
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient

    with smtplib.SMTP_SSL("smtp.gmail.com", 465) as server:
        server.login(sender, password)
        server.sendmail(sender, [recipient], msg.as_string())


def main():
    with open(CONFIG_FILE, "r", encoding="utf-8") as f:
        config = json.load(f)

    currency = config.get("currency", "CAD")
    min_points = config.get("min_data_points_for_sd", 14)
    history = load_history()
    alerts = []

    for route in config.get("routes", []):
        name = route["name"]
        price = fetch_lowest_price(route, currency=currency)
        if price is None:
            continue

        past_prices = history.get(name, [])
        append_history(name, price)

        if len(past_prices) >= min_points:
            mean = statistics.mean(past_prices)
            sd = statistics.stdev(past_prices)
            threshold = mean - 2 * sd
            if price < threshold:
                alerts.append(
                    f"🔥 {name}\n"
                    f"Current price: {price:.0f} {currency} (below Mean {mean:.0f} - 2 SD = {threshold:.0f})\n"
                    f"Dates: {route['depart_date']} -> {route.get('return_date', 'One-way')}\n"
                )
        elif route.get("fallback_target_price") and price <= route["fallback_target_price"]:
            alerts.append(
                f"🎯 {name}\n"
                f"Current price: {price:.0f} {currency} (at or below target {route['fallback_target_price']})\n"
                f"Dates: {route['depart_date']} -> {route.get('return_date', 'One-way')}\n"
            )

    if alerts:
        send_email(
            subject=f"✈️ Flight Price Alert ({len(alerts)} route(s) triggered)",
            body="\n---\n".join(alerts),
        )
        print("Alert email sent!")
    else:
        print("Checked all routes. No deals triggered.")


if __name__ == "__main__":
    main()