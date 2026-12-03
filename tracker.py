import csv
import json
import os
import re
import smtplib
import statistics
from datetime import datetime
from email.mime.text import MIMEText
from fast_flights import FlightQuery, Passengers, create_query, get_flights
CONFIG_FILE = "config.json"
HISTORY_FILE = "history.csv"


def parse_price(price_str: str) -> float | None:
    if not price_str:
        return None
    nums = re.findall(r"\d+", price_str.replace(",", ""))
    return float(nums[0]) if nums else None


def fetch_lowest_price(route: dict) -> float | None:
    try:
        flights = [
            FlightQuery(
                date=route["depart_date"],
                from_airport=route["origin"],
                to_airport=route["destination"],
            )
        ]
        trip_type = "one-way"
        if route.get("return_date"):
            flights.append(
                FlightQuery(
                    date=route["return_date"],
                    from_airport=route["destination"],
                    to_airport=route["origin"],
                )
            )
            trip_type = "round-trip"

        query = create_query(
            flights=flights,
            seat="economy",
            trip=trip_type,
            passengers=Passengers(adults=1),
        )
        result = get_flights(query)
        prices = [parse_price(f.price) for f in result.flights if parse_price(f.price)]
        return min(prices) if prices else None
    except Exception as e:
        print(f"[Error] {route['name']}: {e}")
        return None

def load_history() -> dict[str, list[float]]:
    history = {}
    if not os.path.exists(HISTORY_FILE):
        return history
    with open(HISTORY_FILE, mode="r", newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            history.setdefault(row["route"], []).append(float(row["price"]))
    return history


def append_history(route_name: str, price: float):
    file_exists = os.path.exists(HISTORY_FILE)
    with open(HISTORY_FILE, mode="a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow(["timestamp", "route", "price"])
        writer.writerow([datetime.utcnow().isoformat(), route_name, price])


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

    history = load_history()
    min_points = config.get("min_data_points_for_sd", 14)
    alerts = []

    for route in config["routes"]:
        name = route["name"]
        price = fetch_lowest_price(route)
        if price is None:
            continue

        past_prices = history.get(name, [])
        append_history(name, price)

        # 數據夠多就用 Mean - 2 SD，唔夠就用保底價
        if len(past_prices) >= min_points:
            mean = statistics.mean(past_prices)
            sd = statistics.stdev(past_prices)
            threshold = mean - 2 * sd
            if price < threshold:
                alerts.append(
                    f"🔥 {name}\n"
                    f"現價: {price:.0f} (低於 Mean {mean:.0f} - 2 SD = {threshold:.0f})\n"
                    f"日子: {route['depart_date']} -> {route.get('return_date', '單程')}\n"
                )
        elif price <= route.get("fallback_target_price", 0):
            alerts.append(
                f"🎯 {name}\n"
                f"現價: {price:.0f} (達到心水保底價 {route['fallback_target_price']})\n"
                f"日子: {route['depart_date']} -> {route.get('return_date', '單程')}\n"
            )

    if alerts:
        send_email(
            subject=f"✈️ 機票特價警報！({len(alerts)} 條航線達標)",
            body="\n---\n".join(alerts),
        )
        print("Alert email sent!")
    else:
        print("Checked all routes. No deals triggered.")


if __name__ == "__main__":
    main()