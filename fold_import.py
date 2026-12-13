"""Add a saved Fold snapshot to the portfolio, without touching anything typed or synced.

The snapshot is <data-dir>/fold/import.json, written by whatever can read Fold
(for example an AI assistant using Fold's connector). It never enters git:

    {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": ["0000"],
     "items": [{"id": "a1", "kind": "bank", "label": "Some Bank ••1111",
                "last4": "1111", "value": 1000}],
     "loans": [{"id": "l1", "lender": "Some Lender", "label": "Some Lender car loan",
                "vehicle": true, "balance": 500, "sanctioned": 900, "rate": 9.5,
                "tenureMonths": 36, "opened": "2029-01-01"}]}

Rules: rows made here carry source "fold" and a foldKey. A kind the owner has
already recorded some other way is skipped, so money is never counted twice.
A Fold row whose value was edited by hand is kept as edited. Nothing is deleted.

Loans: each Fold loan is paired with at most one open loan you typed, by lender or,
for vehicle loans, by name. Paired ones are left alone. An unpaired loan is added
only when Fold gives its amount, rate, tenure and start date.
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
    _merge_loans(doc, snapshot.get("loans") or [], excluded, as_of, report)
    return report


def _lender_word(text):
    words = re.findall(r"[a-z0-9]+", str(text or "").lower())
    return words[0] if words else ""


def _same_loan(mine, item):
    word = _lender_word(item.get("lender"))
    if word and word in re.findall(r"[a-z0-9]+", "%s %s" % (mine.get("lender", "").lower(), mine.get("name", "").lower())):
        return True
    return bool(item.get("vehicle")) and bool(re.search(r"\b(car|vehicle|auto|bike)\b", str(mine.get("name") or "").lower()))


def _merge_loans(doc, items, excluded, as_of, report):
    loans = doc.setdefault("loans", [])
    typed = [x for x in loans if x.get("source") != "fold" and x.get("status") != "closed"]
    have = {x.get("foldKey") for x in loans if x.get("source") == "fold"}
    for item in items:
        if not isinstance(item, dict) or not str(item.get("id") or ""):
            raise SnapshotError("Every loan needs an id.")
        label = str(item.get("label") or "Loan").strip()[:80]
        balance, key = _number(item.get("balance")), "fold:loan:%s" % item["id"]
        pair = next((x for x in typed if _same_loan(x, item)), None)
        if str(item.get("last4") or "") in excluded - {""}:
            report["skipped"].append({"label": label, "why": "excluded"})
        elif not balance:
            report["skipped"].append({"label": label, "why": "nothing owed"})
        elif pair is not None:
            typed.remove(pair)
            report["skipped"].append({"label": label, "why": "already recorded another way"})
        elif key in have:
            report["unchanged"].append({"label": label})
        elif not (item.get("sanctioned") and item.get("rate") and item.get("tenureMonths") and item.get("opened")):
            report["skipped"].append({"label": label, "why": "Fold lacks its rate or tenure; add it by hand"})
        else:
            loans.append({"id": "fold" + uuid.uuid4().hex[:10], "name": label,
                          "lender": str(item.get("lender") or "")[:80],
                          "principal": _number(item["sanctioned"]), "annualRate": _number(item["rate"]) / 100,
                          "tenureMonths": int(_number(item["tenureMonths"])),
                          "emi": _number(item["emi"]) if item.get("emi") else None,
                          "startDate": str(item["opened"]), "status": "active", "addedMidway": False,
                          "prepayments": [], "source": "fold", "foldKey": key,
                          "notes": "From Fold, as of " + as_of})
            report["added"].append({"label": label})


def _fill(row, value, as_of):
    row.update(invested=value, currentValue=value, foldValue=value, notes="From Fold, as of " + as_of)
