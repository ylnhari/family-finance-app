"""Add a saved Fold snapshot to the portfolio, without touching anything typed or synced.

The snapshot is <data-dir>/fold/import.json, written by whatever can read Fold
(for example an AI assistant using Fold's connector). It never enters git:

    {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": ["0000"],
     "items": [{"id": "a1", "kind": "bank", "label": "Some Bank ••1111",
                "last4": "1111", "value": 1000}]}

Rules: rows made here carry source "fold" and a foldKey. A kind the owner has
already recorded some other way is skipped, so money is never counted twice.
A Fold row whose value was edited by hand is kept as edited. Nothing is deleted.
"""
import math
import re
import uuid

# kind -> (asset class, pattern that means "already recorded some other way")
KINDS = {
    "bank": ("Liquidity", None),
    "wallet": ("Liquidity", None),
    "cash": ("Liquidity", None),
    "fd": ("Debt", r"\bfd\b|fixed deposit"),
    "epf": ("Debt", r"\be?pf\b|provident"),
    "ppf": ("Debt", r"\bppf\b"),
    "nps": ("Equity", r"\bnps\b"),
    "stocks": ("Equity", r"stock|share|demat|kite|upstox"),
    "mf": ("Equity", r"mutual fund|\bmf\b|\bcoin\b"),
}


class SnapshotError(ValueError):
    pass


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise SnapshotError("Every item needs a value of zero or more.")
    return round(value, 2)


def _covers(row, kind, last4):
    """True when a row that did not come from Fold already records this money."""
    name = str(row.get("category") or "").lower()
    cls = str(row.get("subCategory") or "").lower()
    if kind in ("bank", "wallet", "cash"):
        return cls == "liquidity" or bool(last4 and last4 in name)
    if re.search(KINDS[kind][1], name):
        return True
    # A live broker row in equities holds the same demat shares Fold reports.
    source = str(row.get("source") or "").lower()
    return kind == "stocks" and bool(row.get("liveSync")) and cls == "equity" and ("kite" in source or "upstox" in source)


def merge(doc, view, snapshot):
    """Apply snapshot to doc in place. view is doc with live broker rows added."""
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("items"), list):
        raise SnapshotError("The Fold snapshot has no items list.")
    owner, as_of = str(snapshot.get("owner") or "").strip(), str(snapshot.get("asOf") or "").strip()
    if not owner or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", as_of):
        raise SnapshotError("The Fold snapshot needs an owner and an asOf date.")
    excluded = {str(x) for x in snapshot.get("excludeLast4") or []}
    others = [r for r in view.get("portfolio") or []
              if r.get("source") != "fold" and str(r.get("owner") or "") == owner]
    rows = doc.setdefault("portfolio", [])
    mine = {r["foldKey"]: r for r in rows if r.get("source") == "fold" and r.get("foldKey")}
    report = {"added": [], "updated": [], "unchanged": [], "skipped": []}
    for item in snapshot["items"]:
        if not isinstance(item, dict) or item.get("kind") not in KINDS or not str(item.get("id") or ""):
            raise SnapshotError("Every item needs an id and a known kind.")
        kind, last4 = item["kind"], str(item.get("last4") or "")
        label = str(item.get("label") or kind).strip()[:80]
        value = _number(item.get("value"))
        key = "fold:%s:%s" % (kind, item["id"])
        row = mine.get(key)
        if last4 and last4 in excluded:
            report["skipped"].append({"label": label, "why": "excluded"})
        elif any(_covers(r, kind, last4) for r in others):
            why = "already recorded another way"
            if row:
                why += "; delete the Fold row or the other one"
            report["skipped"].append({"label": label, "why": why})
        elif row is None:
            row = {"id": "fold" + uuid.uuid4().hex[:10], "category": label, "subCategory": KINDS[kind][0],
                   "owner": owner, "maturityAge": 0, "maturityMonths": 0, "source": "fold", "foldKey": key}
            _fill(row, value, as_of)
            rows.append(row)
            report["added"].append({"label": label})
        elif row.get("currentValue") != row.get("foldValue"):
            report["skipped"].append({"label": label, "why": "edited by hand, kept as it is"})
        else:
            report["unchanged" if row.get("foldValue") == value else "updated"].append({"label": label})
            _fill(row, value, as_of)
    return report


def _fill(row, value, as_of):
    row.update(invested=value, currentValue=value, foldValue=value, notes="From Fold, as of " + as_of)
