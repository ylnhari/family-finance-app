"""Holdings import from broker CSV exports.

No broker APIs (Kite Connect is paid); instead you download the holdings CSV
from each broker's console and drop it in imports/. The parser is
header-alias based so the same code reads Kite Console, Upstox and Coin
exports without per-broker subclasses. Wint Wealth has no plain CSV export,
but its own xlsx "Holding Statement" / "Upcoming Cashflow Statement"
reports are parsed directly by wintwealth.build_bond_rows via
import_wint_statement below. set_manual_holdings remains as a fallback for
brokers with no exportable report at all.
"""

import csv
from datetime import date
from pathlib import Path

from . import store, wintwealth

# canonical field -> header names seen across Kite Console / Upstox / Coin exports
HEADER_ALIASES = {
    "symbol": ["symbol", "instrument", "tradingsymbol", "scheme name", "company name", "stock name"],
    "isin": ["isin"],
    "quantity": ["quantity available", "quantity", "qty", "qty.", "units", "net quantity"],
    "avg_price": ["average price", "avg. cost", "avg cost", "avg price", "average cost price", "purchase nav", "buy average"],
    "last_price": ["previous closing price", "ltp", "last price", "closing price", "current nav", "close price"],
}

_NUMERIC = {"quantity", "avg_price", "last_price"}


def _match_headers(fieldnames):
    """Map canonical field -> actual CSV column name, or None if absent."""
    normalized = {name.strip().lower(): name for name in fieldnames if name}
    mapping = {}
    for field, aliases in HEADER_ALIASES.items():
        mapping[field] = next((normalized[a] for a in aliases if a in normalized), None)
    return mapping


def _to_float(raw) -> float:
    if raw is None:
        return 0.0
    cleaned = str(raw).replace(",", "").replace("₹", "").strip()
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def row_value(row: dict) -> float:
    """Current value of one holdings row: the stored value, else quantity x last price."""
    value = row.get("value")
    if value is not None:
        return float(value)
    return float(row.get("quantity") or 0) * float(row.get("last_price") or 0)


def cost_basis(row: dict):
    """What was paid for a holdings row, or None when the source gave no cost.

    Bond rows carry total_invested (Wint Wealth); everything else is quantity x average
    price. A position with a quantity but no average price (a bonus or transferred-in
    holding) has an UNKNOWN basis: counting it as "invested 0" would book its whole value
    as profit."""
    total = row.get("total_invested")
    if total is not None:
        return float(total)
    quantity = float(row.get("quantity") or 0)
    average = float(row.get("avg_price") or 0)
    if quantity > 0 and average > 0:
        return quantity * average
    return None


def position_totals(rows) -> dict:
    """{current, invested, gain, unpriced} for a list of holdings rows.

    Rows with no known cost basis are carried at their current value (zero gain): they
    stay in the total but never inflate the gain, and `unpriced` says how many there were.
    Every page that shows invested/gain uses this one rule so they cannot disagree."""
    current = invested = 0.0
    unpriced = 0
    for row in rows or []:
        value = row_value(row)
        basis = cost_basis(row)
        current += value
        if basis is None:
            invested += value
            if value:
                unpriced += 1
        else:
            invested += basis
    return {"current": round(current, 2), "invested": round(invested, 2),
            "gain": round(current - invested, 2), "unpriced": unpriced}


def priced_cost_basis(rows) -> float:
    """Sum of known cost basis only (excludes holdings carried at current value)."""
    total = 0.0
    for row in rows or []:
        basis = cost_basis(row)
        if basis is not None:
            total += basis
    return round(total, 2)


def _pos_float(raw):
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, str) and not raw.strip():
        return None
    value = _to_float(raw)
    return value if value > 0 else None


def gold_totals(gold_rows) -> dict:
    """Totals for physical gold rows from finances.json.

    Mirrors public/finance-math.js computeGoldTotals():
      - unpriced:  no positive perGramValue -> excluded from totals
      - estimated: positive perGramValue, no positive purchasePrice ->
                   counted at today's value with zero gain (estimate)
      - priced:    positive perGramValue and purchasePrice -> real cost basis & gain
    Return % uses known (priced) cost basis only so estimates never dilute returns.
    """
    priced_cur = priced_inv = estimated_cur = 0.0
    priced_grams = estimated_grams = unpriced_grams = total_grams = 0.0
    priced_count = estimated_count = unpriced_count = 0
    for g in gold_rows or []:
        if not isinstance(g, dict):
            continue
        grams = max(0.0, _to_float(g.get("grams")))
        total_grams += grams
        cur_rate = _pos_float(g.get("perGramValue"))
        if cur_rate is None:
            unpriced_count += 1
            unpriced_grams += grams
            continue
        cur = grams * cur_rate
        buy_rate = _pos_float(g.get("purchasePrice"))
        if buy_rate is None:
            estimated_count += 1
            estimated_grams += grams
            estimated_cur += cur
        else:
            priced_count += 1
            priced_grams += grams
            priced_cur += cur
            priced_inv += grams * buy_rate
    priced_gain = priced_cur - priced_inv
    total_cur = priced_cur + estimated_cur
    total_inv = priced_inv + estimated_cur
    return {
        "current": round(total_cur, 2),
        "invested": round(total_inv, 2),
        "gain": round(priced_gain, 2),
        "priced_current": round(priced_cur, 2),
        "priced_invested": round(priced_inv, 2),
        "priced_grams": round(priced_grams, 3),
        "priced_count": priced_count,
        "estimated_value": round(estimated_cur, 2),
        "estimated_grams": round(estimated_grams, 3),
        "estimated_count": estimated_count,
        "unpriced_grams": round(unpriced_grams, 3),
        "unpriced_count": unpriced_count,
        "total_grams": round(total_grams, 3),
        "return_pct": round(priced_gain / priced_inv * 100, 2) if priced_inv > 0 else None,
    }


def parse_holdings_csv(path: Path) -> list:
    """Return [{symbol, isin, quantity, avg_price, last_price, value, pnl_pct}]."""
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        if not reader.fieldnames:
            raise ValueError(f"{path.name}: empty or not a CSV")
        mapping = _match_headers(reader.fieldnames)
        if not mapping["symbol"] or not mapping["quantity"]:
            raise ValueError(
                f"{path.name}: could not find symbol/quantity columns "
                f"(headers: {reader.fieldnames})"
            )
        rows = []
        for raw in reader:
            row = {}
            for field, column in mapping.items():
                value = raw.get(column) if column else None
                row[field] = _to_float(value) if field in _NUMERIC else (value or "").strip()
            if not row["symbol"] or row["quantity"] <= 0:
                continue
            row["value"] = round(row["quantity"] * row["last_price"], 2)
            invested = row["quantity"] * row["avg_price"]
            row["pnl_pct"] = round((row["value"] - invested) / invested * 100, 2) if invested else 0.0
            rows.append(row)
    return rows


def import_holdings(account_id: str, csv_path: Path) -> dict:
    """Parse a broker CSV and store it as today's snapshot for the account."""
    if account_id not in {a["id"] for a in store.accounts()}:
        raise ValueError(f"unknown account: {account_id}")
    rows = parse_holdings_csv(csv_path)
    holdings = store.load("holdings", default={})
    holdings[account_id] = {
        "as_of": date.today().isoformat(),
        "source": csv_path.name,
        "rows": rows,
    }
    store.save("holdings", holdings)
    return holdings[account_id]


def set_manual_holdings(account_id: str, rows: list) -> dict:
    """For brokers without CSV export (Wint Wealth bonds): store rows directly.

    Each row: {symbol, quantity, avg_price, last_price} — value/pnl computed.
    """
    if account_id not in {a["id"] for a in store.accounts()}:
        raise ValueError(f"unknown account: {account_id}")
    cleaned = []
    for r in rows:
        qty, avg, ltp = _to_float(r.get("quantity")), _to_float(r.get("avg_price")), _to_float(r.get("last_price"))
        value = round(qty * ltp, 2)
        invested = qty * avg
        cleaned.append({
            "symbol": str(r.get("symbol", "")).strip(),
            "isin": str(r.get("isin", "")).strip(),
            "quantity": qty,
            "avg_price": avg,
            "last_price": ltp,
            "value": value,
            "pnl_pct": round((value - invested) / invested * 100, 2) if invested else 0.0,
        })
    holdings = store.load("holdings", default={})
    holdings[account_id] = {"as_of": date.today().isoformat(), "source": "manual", "rows": cleaned}
    store.save("holdings", holdings)
    return holdings[account_id]


def import_wint_statement(account_id: str, holding_path: Path, cashflow_path: Path = None,
                          summary_path: Path = None) -> dict:
    """Parse Wint Wealth's own xlsx exports (Holding Statement, optionally
    paired with Upcoming Cashflow Statement, and an Investment Summary for
    purchase dates) and store as today's snapshot. Passing the multi-sheet
    master workbook as ``holding_path`` supplies all three at once.
    """
    if account_id not in {a["id"] for a in store.accounts()}:
        raise ValueError(f"unknown account: {account_id}")
    rows = wintwealth.build_bond_rows(holding_path, cashflow_path, summary_path)
    holdings = store.load("holdings", default={})
    holdings[account_id] = {"as_of": date.today().isoformat(), "source": holding_path.name, "rows": rows}
    store.save("holdings", holdings)
    return holdings[account_id]


def all_holdings() -> dict:
    return store.load("holdings", default={})
