import copy
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fold_import  # noqa: E402

SNAP = {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": ["9999"], "items": [
    {"id": "b1", "kind": "bank", "label": "Demo Bank ••1111", "last4": "1111", "value": 1000},
    {"id": "b2", "kind": "bank", "label": "Demo Bank ••9999", "last4": "9999", "value": 5000},
    {"id": "f1", "kind": "fd", "label": "Demo FD", "value": 2000},
    {"id": "s1", "kind": "stocks", "label": "Demo shares", "value": 3000},
]}
TYPED = {"id": "m1", "category": "FD - Demo", "subCategory": "Debt", "owner": "Asha", "currentValue": 7, "invested": 7}
LIVE = {"id": "l1", "category": "Asha", "subCategory": "Equity", "owner": "Asha", "liveSync": True, "source": "kite api"}


class MergeTests(unittest.TestCase):
    def merge(self, doc, snap=SNAP):
        return fold_import.merge(doc, {"portfolio": doc.get("portfolio", []) + [LIVE]}, snap)

    def test_adds_what_is_new_and_updates_the_matching_typed_row(self):
        doc = {"portfolio": [copy.deepcopy(TYPED)]}
        report = self.merge(doc)
        row = doc["portfolio"][0]
        self.assertEqual((row["category"], row["currentValue"], row["invested"], row["source"]),
                         ("FD - Demo", 2000, 7, "fold"))
        self.assertIn({"label": "FD - Demo", "old": 7, "new": 2000}, report["updated"])
        self.assertEqual([r["category"] for r in doc["portfolio"][1:]], ["Demo Bank ••1111"])
        self.assertEqual(doc["portfolio"][1]["source"], "fold")
        self.assertEqual(sorted(s["why"] for s in report["skipped"]), ["already recorded another way", "excluded"])

    def test_running_twice_updates_in_place_and_keeps_hand_edits(self):
        doc = {"portfolio": []}
        self.merge(doc)
        count = len(doc["portfolio"])
        newer = copy.deepcopy(SNAP)
        newer["items"][0]["value"] = 1500
        self.assertEqual(len(self.merge(doc, newer)["updated"]), 1)
        self.assertEqual(len(doc["portfolio"]), count)
        doc["portfolio"][0]["currentValue"] = 42
        self.merge(doc)
        self.assertEqual(doc["portfolio"][0]["currentValue"], 42)

    def test_typed_rows_follow_fold_only_when_the_match_is_unambiguous(self):
        def typed(name, cls="Debt", owner="Asha"):
            return {"category": name, "subCategory": cls, "owner": owner, "currentValue": 1, "invested": 1}
        doc = {"portfolio": [typed("FD - North"), typed("FD - Sooth"), typed("NPS", "Equity"),
                             typed("PF"), typed("PF old"), typed("Cash at home", "Liquidity"),
                             typed("NPS", "Equity", "Ravi")]}
        snapshot = {"asOf": "2030-01-31", "owner": "Asha", "items": [
            {"id": "f1", "kind": "fd", "label": "North Bank FD", "value": 10},
            {"id": "f2", "kind": "fd", "label": "South Bank FD", "value": 20},
            {"id": "n", "kind": "nps", "label": "NPS", "value": 30},
            {"id": "e", "kind": "epf", "label": "EPF", "value": 40},
            {"id": "b", "kind": "bank", "label": "Demo Bank ••1111", "last4": "1111", "value": 50}]}
        fold_import.merge(doc, doc, snapshot)
        self.assertEqual([r["currentValue"] for r in doc["portfolio"]], [10, 1, 30, 1, 1, 1, 1])
        snapshot["items"][0]["value"] = 11
        report = fold_import.merge(doc, doc, snapshot)
        self.assertEqual(report["updated"], [{"label": "FD - North", "old": 10, "new": 11}])
        self.assertEqual(doc["portfolio"][0]["invested"], 1)

    def test_contradicting_or_doubtful_rows_are_never_overwritten(self):
        def typed(name, cls="Debt"):
            return {"category": name, "subCategory": cls, "owner": "Asha", "currentValue": 500, "invested": 500}
        cases = [
            ([typed("FD - North")], [("fd", "South Bank FD", None, 20)]),
            ([typed("North Savings", "Liquidity")], [("bank", "South Savings ••2222", "2222", 15)]),
            ([typed("North joint 0000", "Liquidity")], [("bank", "North ••1111", "1111", 15)]),
            ([typed("Gold coin", "Gold")], [("mf", "Index Fund", None, 12)]),
            ([typed("Employer shares (RSU)", "Equity")], [("stocks", "Demat holdings", None, 40)]),
            ([typed("FD - North")], [("fd", "North Bank FD", None, 0)]),
            ([typed("FD - North"), typed("FD - Post office")],
             [("fd", "North Bank FD", None, 10), ("fd", "North Bank FD", None, 20)]),
            ([typed("North savings", "Liquidity")], [("bank", "North ••1111", "1111", 2), ("bank", "North ••2222", "2222", 3)]),
        ]
        for rows, items in cases:
            snapshot = {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": ["0000"], "items": [
                {"id": str(n), "kind": k, "label": label, "last4": last4, "value": v}
                for n, (k, label, last4, v) in enumerate(items)]}
            for _ in range(2):
                doc = {"portfolio": copy.deepcopy(rows)} if _ == 0 else doc
                fold_import.merge(doc, doc, snapshot)
                self.assertEqual(doc["portfolio"][:len(rows)], rows, rows[0]["category"])

    def test_a_shared_word_alone_never_pairs_rows(self):
        def typed(name, cls="Equity", **extra):
            return dict({"category": name, "subCategory": cls, "owner": "Asha", "currentValue": 500, "invested": 500}, **extra)
        for name, kind, label, last4 in [("North Midcap MF", "mf", "North Flexi Cap Mutual Fund", None),
                                         ("North FD 1111", "fd", "North FD", "2222")]:
            doc = {"portfolio": [typed(name)]}
            fold_import.merge(doc, doc, {"asOf": "2030-01-31", "owner": "Asha", "excludeLast4": [""], "items": [
                {"id": "x", "kind": kind, "label": label, "last4": last4, "value": 9}]})
            self.assertEqual(doc["portfolio"][0]["currentValue"], 500, name)

    def test_your_notes_survive_adoption_and_funds_are_not_added_twice(self):
        row = {"category": "Index Fund", "subCategory": "Equity", "owner": "Asha", "currentValue": 5, "notes": "for school"}
        doc = {"portfolio": [row, {"category": "Asha", "subCategory": "Mutual funds", "owner": "Family", "currentValue": 5,
                                   "liveSync": True}]}
        report = fold_import.merge(doc, doc, {"asOf": "2030-01-31", "owner": "Asha", "items": [
            {"id": "m", "kind": "mf", "label": "Index Fund", "value": 9}]})
        self.assertEqual(len(doc["portfolio"]), 2, report)
        self.assertEqual(row["notes"], "for school")

    def test_lender_noise_words_and_vehicle_type(self):
        loans = [{"id": "t1", "name": "Car loan", "lender": "Bank of North", "status": "active"}]
        terms = {"sanctioned": 900, "rate": 9, "tenureMonths": 12, "opened": "2029-01-01", "balance": 5}
        doc = {"loans": copy.deepcopy(loans)}
        fold_import.merge(doc, doc, {"asOf": "2030-01-31", "owner": "Asha", "items": [], "loans": [
            dict(terms, id="a", lender="Bank of South", label="South home"),
            dict(terms, id="b", lender="East", label="East bike loan", vehicle=True)]})
        self.assertEqual([x["name"] for x in doc["loans"][1:]], ["South home", "East bike loan"])

    def test_family_holdings_keep_their_own_owner(self):
        doc = {"portfolio": [{"category": "FD with bank", "subCategory": "Debt", "owner": "Asha", "currentValue": 5},
                             {"category": "FD elsewhere", "subCategory": "Debt", "owner": "Asha", "currentValue": 5}]}
        snapshot = {"asOf": "2030-01-31", "owner": "Asha", "items": [
            {"id": "f1", "kind": "fd", "label": "Own FD", "value": 10},
            {"id": "f2", "kind": "fd", "label": "Parent FD", "owner": "Ravi", "value": 20}]}
        report = fold_import.merge(doc, doc, snapshot)
        self.assertEqual([x["label"] for x in report["added"]], ["Parent FD"])
        added = doc["portfolio"][-1]
        self.assertEqual((added["owner"], added["foldAsOf"]), ("Ravi", "2030-01-31"))

    def test_another_owners_rows_do_not_count_as_recorded(self):
        doc = {"portfolio": [dict(TYPED, owner="Ravi")]}
        self.merge(doc)
        self.assertIn("Demo FD", [r["category"] for r in doc["portfolio"]])

    def test_numbers_in_a_name_must_agree_and_a_skipped_item_still_counts_as_a_rival(self):
        def row(name, cls="Debt"):
            return {"id": "r", "category": name, "subCategory": cls, "owner": "Asha", "currentValue": 5}
        doc = {"portfolio": [row("NPS Tier 1")]}
        self.merge(doc, dict(SNAP, items=[{"id": "n2", "kind": "nps", "label": "NPS Tier 2", "value": 9}]))
        self.assertEqual(doc["portfolio"][0]["currentValue"], 5)
        doc = {"portfolio": [row("FD")]}
        self.merge(doc, dict(SNAP, items=[{"id": "a", "kind": "fd", "label": "FD Alpha", "value": 0},
                                          {"id": "b", "kind": "fd", "label": "FD Beta", "value": 9}]))
        self.assertEqual(doc["portfolio"][0]["currentValue"], 5)

    def test_the_only_row_of_a_kind_still_has_to_agree_on_its_number(self):
        doc = {"portfolio": [{"id": "r", "category": "FD 1", "subCategory": "Debt", "owner": "Asha", "currentValue": 5}]}
        self.merge(doc, dict(SNAP, items=[{"id": "f2", "kind": "fd", "label": "FD 2", "value": 9}]))
        self.assertEqual(doc["portfolio"][0]["currentValue"], 5)

    def test_one_run_adds_everything_a_second_run_would(self):
        doc = {"portfolio": [{"id": "r", "category": "FD Alpha", "subCategory": "Debt", "owner": "Asha", "currentValue": 5}]}
        snap = dict(SNAP, items=[{"id": "a", "kind": "fd", "label": "FD Alpha", "value": 8},
                                 {"id": "b", "kind": "fd", "label": "FD Beta", "value": 9}])
        self.merge(doc, snap)
        first = copy.deepcopy(doc["portfolio"])
        self.assertEqual(sorted(r["currentValue"] for r in first), [8, 9])
        self.merge(doc, snap)
        self.assertEqual(doc["portfolio"], first)

    def test_a_typed_gold_fund_is_not_added_twice(self):
        typed = {"id": "g", "category": "Gold Mutual Fund", "subCategory": "Gold", "owner": "Asha", "currentValue": 5}
        doc = {"portfolio": [dict(typed)]}
        self.merge(doc, dict(SNAP, items=[{"id": "g1", "kind": "mf", "label": "Demo Gold Fund", "value": 9}]))
        self.assertEqual(len(doc["portfolio"]), 1)

    def test_one_lender_with_two_kinds_of_loan_is_not_one_loan(self):
        self.assertFalse(fold_import._same_loan({"name": "Car Loan", "lender": "Alpha"},
                                                {"lender": "Alpha", "label": "Alpha home"}))
        self.assertTrue(fold_import._same_loan({"name": "Home Loan", "lender": "Alpha"},
                                               {"lender": "Alpha", "label": "Alpha home"}))

    def test_loans_pair_with_typed_ones_and_only_complete_new_ones_are_added(self):
        typed = [{"id": "t1", "name": "Home loan", "lender": "Alpha Housing", "status": "active"},
                 {"id": "t2", "name": "Car Loan", "lender": "", "status": "active"}]
        full = {"sanctioned": 900, "rate": 9.5, "tenureMonths": 36, "opened": "2029-01-01"}
        snap = dict(SNAP, items=[], loans=[
            {"id": "a", "lender": "Alpha Housing Finance", "label": "Alpha home", "balance": 500},
            {"id": "c", "lender": "Beta Bank", "label": "Beta auto", "vehicle": True, "balance": 500},
            {"id": "n", "lender": "Gamma", "label": "Gamma paid off", "balance": 0},
            {"id": "d", "lender": "Delta", "label": "Delta, no terms", "balance": 5},
            dict(full, id="e", lender="Alpha", label="Second Alpha loan", balance=800),
        ])
        doc = {"loans": copy.deepcopy(typed)}
        self.merge(doc, snap)
        self.assertEqual(doc["loans"][:2], typed)
        self.assertEqual([x["name"] for x in doc["loans"][2:]], ["Second Alpha loan"])
        self.assertAlmostEqual(doc["loans"][2]["annualRate"], 0.095)
        self.merge(doc, snap)
        self.assertEqual(len(doc["loans"]), 3)

    def test_bad_snapshot_changes_nothing(self):
        for bad in ({}, {"items": []}, dict(SNAP, items=[{"id": "x", "kind": "bank", "value": -1}])):
            with self.assertRaises(fold_import.SnapshotError):
                self.merge({"portfolio": []}, bad)


if __name__ == "__main__":
    unittest.main()
