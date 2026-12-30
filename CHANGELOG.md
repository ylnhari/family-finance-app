# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and the project
uses [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Changed
- **FIRE planner precedence, goal matching, and source labels** (`CORPUS_MODEL_VERSION` 5):
  - **EPF & NPS**: a Portfolio row beats a figure typed in the planner; typed values are used only when no matching row exists; when only an excluded person holds the Portfolio row, the value stays 0 and the source shows `Excluded` (never `From Portfolio`); both are never counted.
  - **School fees**: the fee typed in the planner beats the Expenses row; the warning when the two differ now says where to change each figure (`School fees a year, now` on the FIRE page, or the matching row on the Expenses page); both are never counted.
  - **College**: goals now support an optional **Counts as college cost** setting (`Auto`, `Yes`, `No`) in the Goals editor — `Yes` or `No` always overrides the Auto guess, and missing means `Auto`. Auto matching respects goal type (other types never count), treats `college`, `university`, `mbbs`, `med school`, `medical school`, `law school`, `business school`, `grad school`, `graduate school`, `school of engineering`, `higher studies`, and `higher education` as explicit college terms (beating `school`/`tuition` exclusions on `Education`), counts bare `degree` for untyped/`Other` goals except `360 degree`, and excludes `reunion`, `gift`, `wedding`, `hoodie`, and adult short courses. Matched goals stay named on screen with a note that the choice can be changed in Goals, and goals with a loan state that only the cash share is counted. Matching runs per goal directly so un-id'd goals cannot collide or be double-counted.
- **Lending repayment rows**: credit (repayment) rows no longer offer or apply cashback or extra charges in any total; `ledger_store.py` and `mcp_ledger_server.py` now reject new cashback, extra charges, or non-fixed `cashbackMode` on repayment rows while keeping legacy stored values untouched and flagged with a warning and per-row notice.
- **Income yearly pay**: one-time bonus is left out of yearly pay everywhere (Family Total, earner KPIs, and summary table) and shown separately.
- **Physical gold totals**: gold is included in investments everywhere investments are totalled — including the Live Investments page (`/invest`, via `GET /api/invest/overview` and `GET /api/invest/summary`) and a local-only summary printed by `daily_brief.py` (never pushed to ntfy). Rows with a current value but no buy price count at today's value with zero gain, labelled as an estimate (`est.`), while keeping buy price optional. Rows with no current value remain labelled `unpriced` (never zero). Gains and return percentages use known cost basis only so estimates do not distort returns. Gold is never added to broker `accounts`, so the dashboard Live Investments widget does not double-count it.
- **Expenses — External Help**: External Help now has its own dedicated editable section (add, edit, delete) on the Expenses page using existing records, counted once in the comparison **above** and no longer nested inside the comparison card. The Add/Edit External Help dialog only creates or edits external help entries (no choosing an ordinary expense section), and saving an expense, external help entry, or section settings can never flip an ordinary expense or whole section into external help or back.

### Fixed
- Defects found by a 29 Dec audit on demo data: cost-share insight wording, Family Total mixing years,
  unpriced-gold labels, phone layouts (cards, forms, Live Investments tables), Cards search focus,
  input validation, loan messages, local dates, document delete errors, staleness boundary and demo data.

### Added
- Bank, wallet and cash balances are shown with their update date and left out of every total.
- FIRE: fields for school fees, parents' ages and how long to cover them. A school fee listed under
  expenses is counted once, in the education pot.

### Fixed
- One Fold import now adds everything a second one would, and a failed save stops an import instead of losing the edit.
- Phone screens show tables as cards; hidden values also flatten donuts, comparison bars and charts.
- A Fold import from inside the planner no longer ends in a "data changed in another session" error.
- The payment schedule of a loan whose EMI a prepayment lowered starts from the original EMI again.
- Deleting investment records and broker sign-in callbacks now wait their turn like other writes.
- Leaving a person out of FIRE takes only their share of EPF and NPS that no portfolio row explains.
- Fold matching respects numbers in names (Tier 1 is not Tier 2) and loan kinds, and no longer adds a typed gold or silver fund twice.
- Hidden values also hide bar lengths, variable pay percentages and listing gains.
- A person still named on records cannot be deleted from settings.
- A save from the standalone planner updates the FIRE history; funded goals count as funded on the dashboard.
- A request body that is not a JSON object is refused with a clear message instead of a server error.
- Security: names are escaped safely inside buttons and chart tooltips, saved links can only be web or
  mail addresses, uploaded HTML or SVG files are downloaded in a sandbox, and the folder check for
  served files cannot be passed by a sibling folder.
- Fold import: a shared word no longer pairs two different holdings or loans, your notes are kept,
  and mutual funds, VPF and savings rows already recorded are not added a second time. **Update from
  Fold** works without the optional sync module.
- **Hide values** also masks editable amounts, the gold rate, bond gains and investment shares.
- Physical gold with no purchase price no longer counts as gain.
- After a "lower my EMI" prepayment, every page shows the new EMI. Loan months no longer shift west of UTC.
- Money typed into the FIRE planner is no longer silently limited, and a spending split of zeros is kept.
- Phone layout: a one-row menu, full-height embedded pages, and tables that fit better.
- Concurrent investment edits and restoring a backup can no longer corrupt a file. Bad request bodies
  return an error instead of dropping the connection.
- Renaming an earner follows through to holdings and cards; owners missing from Settings are kept.
- **Update from Fold** now refreshes a row you typed when it clearly matches one Fold item, keeping your invested amount.
- **Where your salary goes:** one bar splitting a month of in-hand pay into expenses, loan EMIs,
  investments and what stays in hand, with the largest items under each.
- **Cash and bank** is its own home card, apart from the allocation, with an **Update from Fold** button
  that loads the saved snapshot and shows how old it is. The same import runs without a browser:
  `python server.py --import-fold-snapshot`.
- Snapshot items can name a family member as owner. Rows from Fold show the date they were updated.
- **FIRE page in plain sections:** when you can stop, the money you have today by person, editable
  retirement spending by category, why the corpus is that size, what you can safely take out, year-by-year
  growth, separate child education and health cover pots, and assumptions folded away. It replaces the
  earlier two-phase view and its scene. Research notes: `docs/fire-ui-research.md`.
- **Import a saved Fold snapshot (holdings and loans) into your records without double counting. Sync from Fold (not working yet: Fold refuses this client's registration with HTTP 403)** on the FIRE page: sign in on Fold's own page, then pull balances, investments and
  spending with read-only tools, on demand or daily. Tokens and data stay in the gitignored data folder.
  Your records are not changed yet. Needs a Fold plan that includes Fold MCP.
- FIRE planner page at `/fire`: sidebar entry, home card (shown or hidden from Customize), a 3D
  journey with a static fallback, inputs read from the app's own records, and saved overrides for
  every assumption.
- The FIRE planner now runs a two-phase plan (work city, then retirement town) with goal pots,
  separate cost-of-living, home-town, medical and education inflation, Monte Carlo sizing, work and
  passive-income scenarios, an import for plan assumptions and an export of the monthly history.

### Fixed
- Salary Growth and the allocation donuts fill their cards; the "Invested vs Current by Class" bars are
  drawn again; Income, Expenses and Portfolio no longer scroll sideways on a phone.

### Changed
- **Home screen uses the whole width.** The cards dropped by the first redesign are back (spend by
  section, investment mix, outflow by group, investment performance, active loans), cards fill each row,
  key numbers sit in one strip, allocation is a slim bar, and completed goals are folded away.
- Importing a saved Fold snapshot no longer needs the **Use Fold** tick, because it only reads a local file.
- **Investments dashboard (`/invest`) leads with answers, not data sources.** The page used to open on
  broker sync and three IPO lists, with per-account values about 18,000 px down. It now shows total
  value, invested and gain, a "Needs your attention" strip, a card per person (select one to filter), and
  an Accounts table (value, invested, gain, data age) first. IPOs, bonds, flagged positions and
  broker sync / account management are collapsed sections with one-line summaries; their content and
  controls are unchanged, and the open/closed choice is remembered. Powered by the new
  `GET /api/invest/overview` (`investlib/overview.py`).
- **Invested and gain now use one rule everywhere** (`portfolio.position_totals`). A holding with a
  quantity but no known cost basis (a bonus or transferred-in position) is carried at its current value,
  so it no longer inflates the Portfolio page's return; the dashboard footnotes how many there are.

### Fixed
- **Portfolio live rows no longer claim to be freshly updated.** `investlib/bridge.py` stamped
  every synced row `lastSynced = now`, so a snapshot that had not refreshed for weeks still read
  "⟳ live, last updated just now". Rows now carry the snapshot's own date plus `ageDays` /
  `stale` (broker-API sources after 4 days, imports after 30); the badge turns amber
  ("⚠ Nd old") when stale.
- **A broker sync that is failing is now visible.** `brokers.sync()` records every outcome in
  `data/invest/sync_status.json`; `GET /api/invest/tokens` returns it as `sync`, and the Broker
  sync table shows "sync failing" with the reason beside a token that still looks valid
  (previously a rejected holdings fetch left the data silently stale). `POST
  /api/invest/sync/<account>` now returns that reason (`error`, plus `kind` and `code`) instead of
  a bare "401 Client Error".
- **`refresh_tokens.py` no longer reports every failure as "Broker login needed".** Errors are
  classified (`brokers.classify_sync_error`): a rejected token still asks for a login, but a
  blocked fetch (e.g. Upstox static-IP rule, `UDAPI1221`) or an unreachable broker is pushed as
  "Broker sync failing" with the actual reason. `refresh_all()` keeps its old return value.
- **Concurrent saves of one file no longer fail intermittently on Windows.** Windows refuses a
  replace that overlaps another replace of the same file with `PermissionError` ("Access is
  denied"), and `atomic_write.py` retried every loser on the same fixed schedule, so twenty
  simultaneous writers could exhaust the retry budget (seen as a rare failure of
  `test_concurrent_writers_never_corrupt_file_or_leak_tmp_files` on the Windows CI jobs). The
  helper now serialises same-process replaces of one file and lengthens each backoff pause by a
  random 0-50% so writers that do collide drift apart; no pause is shorter than before. The
  previous file is still never truncated, the last replace still wins, and no `.tmp` file is left
  behind. Writes to `finances.json` were already serialised by the server's file lock; this
  mainly protects the unlocked `data/invest/*.json` writers. Writers in different processes
  are still separated by the retry loop alone.

### Added
- **Possible double-count warning on the Portfolio page** — a hand-typed row whose owner, asset
  class, invested and current value all match a synced broker row (within 15%) gets a
  "possible duplicate" chip and a page-level note. Warning only; nothing is merged or removed.
  Pure logic: `findLikelyDuplicateRows` in `public/finance-math.js`; the demo dataset includes
  one example row.
- **Live Investments dashboard** (`/invest`, 2026-07-16) — consolidates personal holdings across
  brokers: Zerodha Kite (multiple accounts), Upstox, Coin mutual funds, Wint Wealth
  bonds (multiple accounts), and smallcase into one view. Supports broker OAuth sync,
  holdings CSV import (`imports/`), Wint Wealth xlsx statement parsing, and manual
  holdings entry, plus buy/sell/keep signals, a bond cashflow view, and an IPO tracker
  (NSE/Upstox subscription sync, apply/skip recommendation, allotment tracking,
  past-IPO history from NSE + Chittorgarh). New CLI tools: `invest_cli.py`
  (import/ipo/wint subcommands), `daily_brief.py` (ntfy.sh phone pushes),
  `refresh_tokens.py` (unattended morning broker token refresh). New `investlib/`
  package, `invest_api.py`, and `config.py` at repo root; `.env.example` added for the
  optional broker/Gemini secrets. `--demo` now also seeds fake invest holdings.
- **Invest account owners + live values in Portfolio** — each invest account (Kite, Upstox,
  Coin, Wint Wealth, smallcase) now has an `owner`, settable via
  `POST /api/invest/accounts/<id>/owner` (auto-adds new names to `settings.persons`); a new
  `GET /api/invest/persons` returns the union of finances persons and account owners. Any
  owned account with holdings is injected into the finances Portfolio as a server-owned
  `liveSync` row (`investlib/bridge.py`) on every `GET`/`PUT /api/data` — a stale/tampered
  client value can never persist, since `PUT` always recomputes it from the invest store
  before saving. `--demo` seeds owners for the demo invest accounts so the bridge is
  visibly demoable.
- **Lending & borrowing ledger** — track money lent to / borrowed from each person, with
  fixed or percentage cashback, extra charges, cancellations, and a per-year breakdown.
- **"Hide values"** privacy toggle to mask all amounts on screen.
- Cross-process file lock around data writes — no two processes/instances can edit
  `finances.json` at once.
- Single-instance launch: re-running on the same data opens the running instance instead of
  starting a second writer (keyed on app id + data dir, so `--demo`/`--data-dir` still start
  separately).
- GitHub Actions CI running the full suite on Linux and Windows (Python 3.10 & 3.12),
  exercising both file-lock backends (`fcntl` and `msvcrt`).
- `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.gitattributes`, issue/PR templates.

### Changed
- **Dependency policy**: the core server and finance tracker remain Python-stdlib-only
  with nothing to install. The investments module's live broker/NSE/IPO sync is the one
  sanctioned exception — an *optional* extra (`pip install -r requirements-invest.txt`,
  ideally in a repo-local `.venv`); without it, holdings CSV/xlsx import, analysis, and
  manual IPO tracking still work stdlib-only, and the sync buttons just return a clear
  error instead of a crash.
- **Port handling is now deterministic**: the port comes from `ports.json` if present,
  otherwise from `--port`; the server no longer hunts for a free port and **fails clearly if
  the chosen port is already in use**.
- `--host 0.0.0.0` now prints an explicit warning that it exposes `finances.json` on the
  network (there is no authentication).

### Fixed
- **`loanState()` multi-prepayment bug** — two prepayments in the same month over-deducted the
  balance (it subtracted the cumulative prepay each iteration instead of the individual lump
  sum), skewing remaining months and total interest.
- Per-year ledger transaction count no longer includes cancelled rows (they are tracked
  separately).
- A corrupt `data/invest/<collection>.json` now raises a `ValueError` naming the exact file
  (and pointing at a possible `.bak`), instead of a bare `json.JSONDecodeError`, so the sync
  toast tells you which file to fix.
- Startup no longer crashes on Windows consoles using the legacy cp1252 code page (the `⚠`
  warning print raised `UnicodeEncodeError`); stdout/stderr are reconfigured to UTF-8 at
  startup.

[Unreleased]: https://github.com/ylnhari/family-finance-app/commits/main
