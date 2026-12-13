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

    def test_adds_only_what_is_not_already_recorded_and_leaves_typed_rows(self):
        doc = {"portfolio": [copy.deepcopy(TYPED)]}
        report = self.merge(doc)
        self.assertEqual(doc["portfolio"][0], TYPED)
        self.assertEqual([r["category"] for r in doc["portfolio"][1:]], ["Demo Bank ••1111"])
        self.assertEqual(doc["portfolio"][1]["source"], "fold")
        self.assertEqual(sorted(s["why"] for s in report["skipped"]),
                         ["already recorded another way", "already recorded another way", "excluded"])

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

    def test_another_owners_rows_do_not_count_as_recorded(self):
        doc = {"portfolio": [dict(TYPED, owner="Ravi")]}
        self.merge(doc)
        self.assertIn("Demo FD", [r["category"] for r in doc["portfolio"]])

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
