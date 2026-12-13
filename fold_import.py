"""Bring a saved Fold snapshot into the portfolio.

The snapshot is <data-dir>/fold/import.json, written by whatever can read Fold
(for example an AI assistant using Fold's connector). It never enters git:

    {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": ["0000"],
     "items": [{"id": "a1", "kind": "bank", "label": "Some Bank ••1111",
                "last4": "1111", "value": 1000}],
     "loans": [{"id": "l1", "lender": "Some Lender", "label": "Some Lender car loan",
                "vehicle": true, "balance": 500, "sanctioned": 900, "rate": 9.5,
                "tenureMonths": 36, "opened": "2029-01-01"}]}

Rules: rows made here carry source "fold" and a foldKey. An item may name its own "owner" (a family member).
Money that person has already typed is never counted twice: when one typed row clearly matches one item
(by account digits or name, or by being the only row and the only item of that kind), that row takes Fold's
value and follows Fold from then on, keeping its name and invested amount. Otherwise the item is skipped.
Broker-synced rows are never changed. A Fold row whose value was edited by hand is kept as edited.
Nothing is deleted.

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
    "epf": ("Debt", r"\be?pf\b|\bvpf\b|\bepfo\b|provident"),
    "ppf": ("Debt", r"\bppf\b"),
    "nps": ("Equity", r"\bnps\b"),
    "stocks": ("Equity", r"stock|share|demat|kite|upstox"),
    "mf": ("Equity", r"mutual fund|\bmf\b|\bcoin\b|\belss\b|index fund|(flexi|large|mid|small|multi)[ -]?cap"),
}


class SnapshotError(ValueError):
    pass


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise SnapshotError("Every item needs a value of zero or more.")
    return round(value, 2)


def _covers(row, kind, last4, label=""):
    """True when a row that did not come from Fold already records this money."""
    name = str(row.get("category") or "").lower()
    cls = str(row.get("subCategory") or "").lower()
    if kind in ("bank", "wallet", "cash"):
        return (cls == "liquidity" or bool(last4 and last4 in name)
                or bool(re.search(r"\b(savings (a/?c|account)|bank (a/?c|account|balance)|wallet|cash in hand)\b|^cash$", name)))
    if kind == "mf":
        # A gold or silver row covers only a fund in that metal, and only if it reads as a fund.
        metal = re.search(r"\b(gold|silver)\b", name)
        if metal and not re.search(r"\b%s\b" % metal.group(1), label.lower()):
            return False
    if re.search(KINDS[kind][1], name) or (kind == "mf" and "mutual" in cls):
        return True
    # A live broker row in equities holds the same demat shares Fold reports.
    source = str(row.get("source") or "").lower()
    return kind == "stocks" and bool(row.get("liveSync")) and cls == "equity" and ("kite" in source or "upstox" in source)


# Words that say what kind of thing a row is, not whose it is or where it is held.
_COMMON = {"fd", "fixed", "deposit", "deposits", "bank", "account", "accounts", "of", "the", "india", "first", "and",
           "fold", "family", "space", "fund", "funds", "mutual", "savings", "saving", "joint", "nps", "epf", "pf", "ppf",
           "provident", "pension", "stock", "stocks", "share", "shares", "demat", "etfs", "mf", "coin", "kite",
           "upstox", "holdings", "total", "a", "c"}


def _words(text):
    return set(re.findall(r"[a-z]+", str(text or "").lower())) - _COMMON


def _numbers(text):
    return set(re.findall(r"\d+", str(text or "")))


def _pairs(rows, typed_rows, items, owner, excluded):
    """foldKey -> the typed row that records the same money, only where nothing contradicts the match."""
    have = {r.get("foldKey") for r in rows if r.get("source") == "fold"}
    live = [r for r in typed_rows if r.get("liveSync")]
    open_items, same_kind = {}, {}
    for item in items:
        if not isinstance(item, dict) or item.get("kind") not in KINDS or not str(item.get("id") or ""):
            continue
        kind, last4 = item["kind"], str(item.get("last4") or "")
        key = "fold:%s:%s" % (kind, item["id"])
        holder = str(item.get("owner") or "").strip() or owner
        value = item.get("value")
        same_kind[(holder, kind)] = same_kind.get((holder, kind), 0) + 1
        # A zero is never allowed to wipe a figure someone typed.
        if key in have or (last4 and last4 in excluded) or not value:
            continue
        if any(str(r.get("owner") or "") == holder and _covers(r, kind, last4, str(item.get("label") or "")) for r in live):
            continue
        open_items[key] = (holder, kind, last4, _words(item.get("label")) - _words(holder), _numbers(item.get("label")),
                          str(item.get("label") or ""))

    def candidates(holder, kind, last4, label):
        found = []
        for r in rows:
            name = str(r.get("category") or "").lower()
            if (r.get("source") == "fold" or r.get("liveSync") or str(r.get("owner") or "") != holder
                    or not _covers(r, kind, last4, label) or any(x in name for x in excluded)
                    or re.search(r"\b(gold|silver|rsu|esop)\b", name)):
                continue
            found.append(r)
        return found

    wanted = {}
    for key, (holder, kind, last4, words, numbers, label) in open_items.items():
        found = candidates(holder, kind, last4, label)
        if kind in ("bank", "wallet", "cash"):
            # Any cash row "covers" a bank account, so these pair by account digits only.
            found = [r for r in found if last4 and last4 in str(r.get("category") or "")]
        else:
            def clashes(r):                 # "FD 1" is not "FD 2"
                theirs = _numbers(r.get("category"))
                return bool(theirs and numbers and not theirs & numbers)
            found = [r for r in found if not clashes(r)]
            own = {id(r): _words(r.get("category")) - _words(holder) for r in found}
            # A shared word is not enough: neither name may say something the other contradicts,
            # and account digits, where both carry them, must agree.
            def agrees(r):
                digits = re.findall(r"\d{4}", str(r.get("category") or ""))
                return (not (digits and last4 and last4 not in digits)
                        and bool(words & own[id(r)]) and (own[id(r)] <= words or words <= own[id(r)]))
            found = [r for r in found if not (last4 and re.findall(r"\d{4}", str(r.get("category") or ""))
                                              and last4 not in re.findall(r"\d{4}", str(r.get("category") or "")))]
            named = [r for r in found if agrees(r)]
            # Without a shared name, pair only the single row that says nothing the item does not.
            alone = same_kind.get((holder, kind)) == 1
            found = named or ([r for r in found if not own[id(r)]] if len(found) == 1 and alone else [])
        if len(found) == 1:
            wanted[key] = found[0]
    claims = [id(r) for r in wanted.values()]
    return {key: row for key, row in wanted.items() if claims.count(id(row)) == 1}


def merge(doc, view, snapshot):
    """Apply snapshot to doc in place. view is doc with live broker rows added."""
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("items"), list):
        raise SnapshotError("The Fold snapshot has no items list.")
    owner, as_of = str(snapshot.get("owner") or "").strip(), str(snapshot.get("asOf") or "").strip()
    if not owner or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", as_of):
        raise SnapshotError("The Fold snapshot needs an owner and an asOf date.")
    excluded = {str(x) for x in snapshot.get("excludeLast4") or []} - {""}
    typed_rows = [r for r in view.get("portfolio") or [] if r.get("source") != "fold"]
    rows = doc.setdefault("portfolio", [])
    mine = {r["foldKey"]: r for r in rows if r.get("source") == "fold" and r.get("foldKey")}
    report = {"added": [], "updated": [], "unchanged": [], "skipped": []}
    pairs = _pairs(rows, typed_rows, snapshot["items"], owner, excluded)
    # A row about to be adopted is no longer "typed": leaving it in would make this run
    # skip other items that the next run, seeing it as a Fold row, would add.
    typed_rows = [r for r in typed_rows if r not in pairs.values()]
    for item in snapshot["items"]:
        if not isinstance(item, dict) or item.get("kind") not in KINDS or not str(item.get("id") or ""):
            raise SnapshotError("Every item needs an id and a known kind.")
        kind, last4 = item["kind"], str(item.get("last4") or "")
        label = str(item.get("label") or kind).strip()[:80]
        value = _number(item.get("value"))
        key = "fold:%s:%s" % (kind, item["id"])
        # A family member's holding names its own owner; only that person's rows can cover it.
        holder = str(item.get("owner") or "").strip() or owner
        others = [r for r in typed_rows if str(r.get("owner") or "") in (holder, "Family")]
        row = mine.get(key)
        if last4 and last4 in excluded:
            report["skipped"].append({"label": label, "why": "excluded"})
        elif key in pairs:
            typed = pairs[key]
            old = typed.get("currentValue")
            typed.update(source="fold", foldKey=key, foldAdopted=True)
            # Deposits and provident funds cannot lose value, so more "invested" than held is a stale figure.
            if kind in ("fd", "epf", "ppf") and _number(typed.get("invested") or 0) > value:
                typed["invested"] = value
            _fill(typed, value, as_of)
            report["updated"].append({"label": str(typed.get("category") or label), "old": old, "new": value})
        elif not (row and row.get("foldAdopted")) and any(_covers(r, kind, last4, label) for r in others):
            why = "already recorded another way"
            if row:
                why += "; delete the Fold row or the other one"
            report["skipped"].append({"label": label, "why": why})
        elif row is None:
            row = {"id": "fold" + uuid.uuid4().hex[:10], "category": label, "subCategory": KINDS[kind][0],
                   "owner": holder, "maturityAge": 0, "maturityMonths": 0, "source": "fold", "foldKey": key}
            _fill(row, value, as_of)
            rows.append(row)
            report["added"].append({"label": label})
        elif row.get("currentValue") != row.get("foldValue"):
            report["skipped"].append({"label": label, "why": "edited by hand, kept as it is"})
        elif row.get("foldValue") == value:
            report["unchanged"].append({"label": label})
            _fill(row, value, as_of)
        else:
            report["updated"].append({"label": str(row.get("category") or label), "old": row.get("foldValue"), "new": value})
            _fill(row, value, as_of)
    _merge_loans(doc, snapshot.get("loans") or [], excluded, as_of, report)
    return report


# Words many lenders share; they cannot identify one on their own.
_LENDER_NOISE = {"bank", "of", "the", "ltd", "limited", "finance", "financial", "services", "housing", "loan", "loans",
                 "india", "co", "company"}


def _lender_word(text):
    words = re.findall(r"[a-z0-9]+", str(text or "").lower())
    return next((w for w in words if w not in _LENDER_NOISE), "")


_LOAN_TYPES = (("home", r"\b(home|house|mortgage)\b"), ("car", r"\b(car|auto|four.?wheeler)\b"),
               ("bike", r"\b(bike|scooter|motorcycle|two.?wheeler)\b"), ("personal", r"\bpersonal\b"),
               ("education", r"\b(education|student|study)\b"), ("gold", r"\bgold\b"))


def _loan_type(text):
    return next((name for name, pattern in _LOAN_TYPES if re.search(pattern, str(text or "").lower())), "")


def _same_loan(mine, item):
    theirs, ours = _loan_type(item.get("label")), _loan_type(mine.get("name"))
    if theirs and ours and theirs != ours:      # one lender, two different loans
        return False
    word = _lender_word(item.get("lender"))
    name = str(mine.get("name") or "").lower()
    if word and word in re.findall(r"[a-z0-9]+", "%s %s" % (str(mine.get("lender") or "").lower(), name)):
        return True
    if not item.get("vehicle"):
        return False
    two_wheel = r"\b(bike|scooter|motorcycle|two.?wheeler)\b"
    if re.search(two_wheel, str(item.get("label") or "").lower()):
        return bool(re.search(two_wheel, name))
    return bool(re.search(r"\b(car|vehicle|auto)\b", name))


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
    row.update(currentValue=value, foldValue=value, foldAsOf=as_of)
    # A note you wrote on your own row stays yours.
    if not row.get("foldAdopted") or not row.get("notes") or str(row["notes"]).startswith("From Fold"):
        row["notes"] = "From Fold, as of " + as_of
    if not row.get("foldAdopted") or not row.get("invested"):
        row["invested"] = value  # a row you typed keeps what you said you put in
