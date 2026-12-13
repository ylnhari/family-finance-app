#!/usr/bin/env bash
# Run all tests — pure-math (Node) + server/API (Python stdlib). No dependencies.
set -e
cd "$(dirname "$0")"
echo "== Python tests (server, persistence, gemini logic) =="
python -m unittest discover -s tests -p "test_*.py"
echo
echo "== JS tests (financial math, insights, sample data, and search helpers) =="
node --test tests/math.test.js tests/insights.test.js tests/sample.test.js tests/filter.test.js tests/fire.test.js tests/render.test.js
