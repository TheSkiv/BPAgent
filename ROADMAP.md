# PortSystem — Roadmap

End goal (far future): fully automated port-loading workflow, eventually with AI phone
agents handling escalations. This roadmap covers the path to **reliable, mostly-automated
order processing with a human in the loop**, which is the prerequisite for everything else.

---

## The two workflows (central concept)

Cargo type determines the *order of operations*, not just a form field. Every phase below
must respect this branch.

### Packaged cargo (bigbags / pallets / 500kg / 600kg bags)
1. Capture order from email (plates, cargo, **bag count → weight**).
2. **File the PRK in KIPIS** (weight is automatic: `bags × 600 kg`, rare exceptions aside).
3. Print the generated PRK document **and** email it to terminal dispatch.

### Bulk cargo (BULK — literal word, or MOP/gMOP/sMOP potash, which is always bulk here)
1. Capture order from email (plates, cargo; **no weight yet** — a loading-list attachment may
   give a planned quantity, but that's nominal, not the real post-loading weight).
2. **Terminal orders loading itself** — sends its own gate-pass request to KKT dispatch.
   PortSystem observes this inbound (`gate_pass_ordered` state) — it does not send this email.
3. Terminal returns the real weight on paper → **operator enters weight by hand** (built: the
   Pipeline row-click modal's Weight field).
4. File the PRK in KIPIS with the correct weight (still manual — see remaining gap #5).
5. Print + email the PRK document (not built — Phase 3).

> Corrected implication (was: outbound send blocks step 2 — it doesn't, see "Current state").
> Outbound email-send (currently impossible — mail intake has no send capability, IMAP or
> otherwise) is only needed for the **final PRK handoff** (step 5), same as the packaged path.

---

## ▶ CURRENT PRIORITY — PRK completes on its own  *(set 2026-11-09)*

*Goal: a confirmed, non-bulk order goes from "ready" to a saved, verified PRK draft in KIPIS with
no operator click. "Complete" means **up to and including `Saugoti`** — `Pateikti` stays
human-only (RULES.md Rule 1); the operator's job shrinks to reviewing and submitting drafts.
No KIPIS API is available or expected, so this is built on the existing Playwright filler.*

**This is the working checklist.** Follow it item by item; amend it in the same turn whenever an
item is finished, found wrong, split, or a new gap turns up (CLAUDE.md requires this). Other
sections below keep their detail; this list is the order of work. Each item was checked against
the code on 2026-11-09.

### Target workflow (agreed 2026-11-09)

```
1. Intake      AI reads each email, judges KIPIS relevance, extracts plate/cargo/weight/bulk
               → creates order records only. AI never acts on KIPIS. (manual RECHECK, D1)
2. Gate        confirmed sender + all required data present → `ready`
               missing data → user told exactly what is missing; filling it in resumes the order
3. Trigger     pre-made as soon as the order is `ready` (D4)
3b. Check-in   driver calls → real plates compared with the PRK → amended if different (A20)
4. File        Playwright fills the PRK → pre-save checks (AI + deterministic) → Saugoti
               → confirm the save, capture the PRK number
5. Notify      "<plate> PRK completed — please check and submit (Pateikti)"
6. Human       operator presses Pateikti in KIPIS (human-only, RULES.md Rule 1)
7. Detect      PRK list shows Pateiktas → continue
8. Hand off    print the PRK; save an email draft (IMAP Drafts, D7) to dispatch with truck details and the
               PRK PDF attached → notify "press Send"
9. Human       operator presses Send
   On any failure: user notified to finish by hand, with the reason.
Far future:    a phone agent takes the driver's check-in call and fires the step-3 trigger.
```

Principle: **AI reads and proposes, code decides and acts.** Every human step stays human.

### Done (the base we build on)
- ✅ Deterministic PRK fill (`KIPIS_skills/PRK/navigateToCargo.js`), all fields per `steps.md`.
- ✅ Pre-save field read-back (`readBackIssues`); a mismatch blocks `Saugoti`. *(The AI pre-save check was removed: bulk S52, bagged S71 — owner, 2026-11-27.)*
- ✅ `Saugoti` auto-pressed when `KIPIS_DRY_RUN=false`; Pateikti guard (`safePage.js`) on every page.
- ✅ Confirmed-sender gate: only `ready` orders from confirmed senders are eligible.
- ✅ One-at-a-time worker `POST /queue/process-next` (oldest `ready` non-bulk), `isRunning` mutex.
- ✅ Order state store with per-order history; local idempotency via `doneTracker`.
- ✅ Live IMAP intake (re-pinned 2026-11-09), manual RECHECK only.

### To do — in order (each one blocks unattended filing)
- [x] **A1. Never save an unverified form.** *BUILT 2026-11-09; live-verified the same day — first
  draft saved with both checks passing, confirmed correct by the operator.*
  Save rule in `navigateToCargo.js`: the read-back (A2) must pass **and** the AI check must not
  have failed; AI unavailable (`ok:null`) + read-back passed → save (D2). `checkPrkCompletion`
  now returns `ok:null` on a network error or malformed reply instead of crashing the run. A
  blocked save leaves the form open in KIPIS, sets the order to `failed` with the reason (not
  `needs_human` — that state feeds the sender-confirmation panel), and the dashboard shows
  "Not saved — <reason>". Proper fix-and-resume prompts are A15. **Bug found live
  2026-11-09, fixed same day:** the AI check snapshotted the form after the Kroviniai tab was
  opened, when the main tab's fields are hidden and skipped, so it reported plate, payer and
  instructions as empty and blocked a correct form (the read-back had passed). It now gets the
  main tab's snapshot taken before the tab switch plus the Kroviniai tab's. **Second false
  block, live 2026-11-09 (MFR324//NU551, Axan):** read-back passed, but the model demanded
  fields this process never fills (Užsakymo numeris, sender/receiver codes, Siuntos numeris —
  "expected: not empty") despite the prompt. Fixed: the prompt names the only fields to check,
  and a high-severity issue now blocks **only if its expected value is one of the order values
  we filled** — others are logged as "not blocking". Field values in the snapshot are no longer
  cut at 120 characters (the model saw the instructions truncated). Tested offline on the live
  reply (passes) and on wrong payer / wrong weight (still block).
- [x] **A2. Deterministic pre-save field check.** *BUILT 2026-11-09; live-verified (passed on
  three real forms, incl. the transport-row check).* `readBackIssues()` in `checkPrk.js` reads each field straight from the form and
  compares exactly (whitespace/case-insensitive text, numbers, checkboxes): Originalaus
  dokumento numeris, payer code + name, Instrukcijos, both auto checkboxes, a transport row per
  plate, then Svoris bruto and Vietų skaičius. Main-tab fields are read right after the
  transport rows are added (the re-render most likely to wipe a fill). Comparison logic tested
  offline with stand-in fields. **To verify on the first live run:** that a saved transport row
  shows its plate as page text (the transport check looks for that) — if not, every save will
  be blocked with "Transportas <plate>: not on the page" and the check needs a different locator.
- [x] **A3 + A4 DONE — live 2026-11-10:** KPG387//IA977 (Axan, lot 260801-000106-L) saved as
  `261110-002200-PRK` (Ruošiamas); the number was read from the header and stored on the order.
  Built 2026-11-09: `confirmSaved()` waits up to
  20 s after Saugoti for KIPIS's saved-document header
  `Prašymas krovai: <nnnnnn-nnnnnn-PRK>, Ruošiamas, …` (it replaces "Naujas dokumentas"). Found →
  the number and status go on the order (`docs.PRK.number`) and to the dashboard message. Not
  found, or a status other than Ruošiamas → the run throws and the order is `failed`, never
  `done` on a guess; if KIPIS did save it, the rerun's existing-PRK check finds it on the lot.
  - 2026-11-10 live run (KPG387//IA977, Axan) stopped before Saugoti: read-back passed, but the
    AI check reported the plate empty. A saved transport row is page text, not an input, so the
    AI snapshot never contained it (the first run's pass was the model letting it slide). Fixed:
    the snapshot now carries each transport row's text. The rerun on the fix passed and saved.
- [x] **A3. Confirm the save actually happened.** After clicking `Saugoti` the code sets
  `submitted = true` without looking. Wait for the saved-document state (PRK number in the
  header, status `Ruošiamas`, no KIPIS error message) and fail the order if absent.
- [x] **A4. Capture the PRK number at save time** (Phase 2, first half) into
  `docs.PRK.number`. Needed by A3, by dedup (A5) and by the `Šalinti` sweep.
- [~] **A5. Check KIPIS for an existing PRK before filing** (Rule 6). *First part BUILT
  2026-11-09 (replica-tested, not yet live):* the lot search sees a `Autotransportas <plate>` row
  with a PRK and stops; the order goes to `done` with the PRK number and status recorded. Still
  missing: the PRK-list check for PRKs not visible on the lot (e.g. different cargo name). Wire
  `exportPrkList.js` into the worker so a PRK filed by hand, or by a run that crashed after
  saving, blocks a duplicate. `doneTracker` alone cannot see those. **Proven needed
  2026-11-09:** the test truck `MLL371//RZ817` already had a hand-filed PRK
  (`261109-005045-PRK`, *Patvirtintas*) on the ULSAN lot — had the search worked, the run would
  have filed a duplicate. Cheap first check, on the page the filler is already on: a lot sub-row
  with *Krauti/pakrauta į* = `Autotransportas <plate>` (KIPIS writes `MLL371/RZ817`, one slash)
  means a PRK exists for that truck → skip and report.
  - **Second half BUILT 2026-11-10 (live-read, not yet seen stopping a real order):** the batch
    (A8, so also auto-filing) reads KIPIS's PRK list once per batch — the Ruošiamas drafts plus
    documents submitted in the last 2 days (`exportPrkList.recentPrks`) — and skips any ready
    order whose plate is on a PRK there, whoever made it and whatever its cargo; the order gets
    that PRK (`drafted` if Ruošiamas, else `done`). A PRK already on another order of the same
    plate is that trip's, so a same-day second trip is not stopped by it. Live read 2026-11-10:
    120 PRKs; every PortSystem order matched its own number and the hand-filed ones were found
    (KPB950 included). Read-only check: `GET /prk/recent`. RUN PRK (one plate, by hand) still
    relies on the lot check.
  - **Single-slash plates — 2026-11-10:** plates go into KIPIS as `KPB950/GV865` (KIPIS's and
    people's form), not the orders' `KPB950//GV865` — a person searching KIPIS for KPB950 did not
    find its draft. **List filters cleared:** every job that filters the PRK list (cleanup,
    Pateikti watch, the A5 read) clears the status and date filters afterwards, so the
    operator's list in the same window is not left showing only Ruošiamas.
- [x] **A6 DONE 2026-11-10 (tested on today's 48 orders):** exact plate match (normalised: case,
  spaces, slashes); with several Excel rows for one plate, the order being filed picks its row by
  cargo and received time, and still-ambiguous → the order fails with "cannot tell which one to
  file" instead of filing the first row. The batch, Process next and RUN PRK pass the order.
- [ ] **A6. Exact order matching.** `findRowByPlate` matches the Excel row with
  `.includes()` (a short plate can match a longer one) and reads the Excel, not the order the
  worker picked — a same-day second trip can be filed with the first trip's row. File from the
  order-store record by id; exact plate match only.
- [x] **A7. Low stock is a stop — DONE 2026-11-10.** The lot must hold the truck's gross weight
  (lotRegistry.chooseLot, A27), and the release must too, **after our own unsubmitted drafts**:
  each saved order records `loadsFrom` (owner, vessel, lot, gross, release key =
  seller|buyer|vessel|product); `orderStore.pendingReleaseKg` sums today's and yesterday's
  `drafted` orders on that key, and `owners.resolveOrder` takes it off the release's "left"
  (lines with the same key are summed first — Linas Agro has two TSP lines on OSLO CARRIER 2).
  Live: OSLO CARRIER 2 "1 686 t left after 192 t of our drafts". Today's drafts were backfilled.
  Assumption: once an order is done (dispatch email) the release list has caught up.
- [~] **A8. Batch worker — BUILT 2026-11-10 (tested with an empty queue; not yet on real trucks).**
  Dashboard *File all ready* / `POST /queue/file-all`: every ready non-bulk order, oldest first,
  each once; continues past a blocked or failed order; checks the KIPIS session before each and
  stops the whole batch once if KIPIS is logged out or closed. Summary per truck: saved (PRK
  number), already filed, not filed (reason), failed. *Process next* uses the same per-order
  step (`fileOrder`).
- [~] **A9 BUILT 2026-11-10 (tested live; keep-alive effect over hours not yet seen):**
  `browser.probeSession()` — a background request with the window's own cookies to the KIPIS
  app: redirected to `/auth/realms/…` = logged out (verified: a cookie-less request lands there).
  It touches nothing on screen (a menu click would pull the page away from the operator), and
  runs every 10 minutes while idle as the **keep-alive**. Every KIPIS job (RUN PRK, Process next,
  lot search/scan, PRK open/delete, cleanup) checks it first and stops once with "KIPIS is logged
  out — press Open KIPIS and enter the MFA code. No order was touched." *Open KIPIS* on an open
  but logged-out window now logs in again on it (before: "reusing existing page" and nothing
  happened, seen 2026-11-10). Dashboard: "KIPIS: logged in / logged out — … / not open" under
  the buttons, refreshed every minute; session changes are logged with the time, so the real
  idle timeout will show in the server log. Still open: notifications (A17) when it logs out.
- [~] **A9. KIPIS session handling.** *Part BUILT 2026-11-09:* RUN PRK and Process next refuse
  to start while the KIPIS window is not open, and touch no order. Expiry detection mid-run and
  keep-alive still to do. Login needs a human MFA code, so the machine cannot log
  itself back in. The worker must detect an expired session once, stop the whole run (not fail
  every order in turn), and raise a single human task "reopen KIPIS". Keep-alive approved (D3):
  while idle, periodically click between read-only menu pages (e.g. Sekimas → Kroviniai) —
  menu navigation only, never a form action button. Still to find out: the idle timeout, to
  set the interval. **Seen live 2026-11-09:** pressing *Process next PRK* with KIPIS not open
  (or its window closed) takes an order, fails it with "Browser not initialized" / "Target page
  … has been closed", and moves on — two good orders were marked `failed` this way. The worker
  must check the browser is open *before* taking an order and leave the order untouched if not.
- [~] **A10 BUILT 2026-11-10 (classifier tested offline; no live failure yet):** the batch and
  Process next retry an order once on a transient error (timeout, `net::ERR_`, "Užklausa
  negalioja", page re-render) — only if Saugoti was never pressed (`error.saveClicked`; a draft
  may exist, Rule 6) and KIPIS is still logged in. Every run starts at the KIPIS home page, which
  clears the half-filled form and any dialog. Data errors (no lot, no weight, plate not in the
  orders, Kroviniai tab refused) are not retried; they fail with the reason. RUN PRK (operator
  present) does not retry. Still open: retrying `failed` orders in a later batch.
- [x] **A10b. A restart mid-filing — 2026-11-24 (owner: "MML748 is stuck in Working").** A
  PortSystem restart at 10:23:48 (to load new code) stopped MML748//SN218's filing while the lot was
  being chosen (before Saugoti); the order stayed in `filing` and nothing picks that state up.
  Now `recoverInterruptedFilings()` runs at startup (server.js): an order of today/yesterday in
  `filing` becomes `failed` + transient ("Filing interrupted by a PortSystem restart") so A10's
  automatic retry takes it (its round reads KIPIS's PRK list first — a draft saved just before the
  stop is adopted, not filed twice); one already carrying a PRK becomes `drafted`. Live: MML748
  reset at startup, re-queued, filed as 261124-003397-PRK (Ruošiamas). Lesson for code changes: a
  restart can still cut a filing; check nothing is `filing` before stopping node.
- [ ] **A10. Recover from a failed run.** A failure mid-form leaves a popup or half-filled form;
  `failed` orders are never retried. Define: reset to home, retry once for transient errors
  (timeouts), leave data errors (no vessel, no IMP lot, no weight) at `needs_human` with the reason.
- [x] **A11 DONE — live 2026-11-10:** five TSP trucks (NDL364, MPK262, JJJ792, MTR105, MZS371)
  saved as 261110-002385/-002395/-002400/-002407/-002410-PRK and listed under "Waiting for
  you"; closing them via the dispatch email still to be seen live. Built: a saved draft (and an existing
  Ruošiamas PRK found on the lot) now leaves the order `drafted`, with its PRK number. The
  dashboard lists those under "Waiting for you — check the draft in KIPIS and press Pateikti";
  terminal@bpa.lt's dispatch email (sent after Pateikti) moves it to `done`, as does the Done
  button. The plate stays in the done list, so RUN PRK still refuses to file it twice. Still
  open: dry-run `drafted` orders (no number) are not picked by the worker.
- [ ] **A11. Separate "draft saved" from "done".** A saved draft currently moves the order to
  `done`, though the operator still has to press `Pateikti`. Add a `drafted`-awaiting-review
  view so the operator gets a clear "drafts waiting for you" list. (Dry-run `drafted` orders are
  also stuck today: the worker only picks `ready`.)
- [~] **A12. Filing without a click — BUILT 2026-11-10 (not yet seen live).** Intake stays manual
  (D1): mail is fetched only on RECHECK. What runs on its own is filing: when a RECHECK
  (`GET /gmail/emails`) finishes, and every 15 minutes 08:00–18:00, `autoFile` runs the A8 batch
  — only if something is ready, nothing else is running and KIPIS is logged in (else it notes
  why and the next tick tries again). No mail polling timer. Dashboard line under RECHECK: last
  auto-filing run and its result (`GET /queue/auto`).
  **Mail timer added 2026-11-10 (D1 reversed, see D1):** the server checks mail itself every
  `MAIL_CHECK_MINUTES` (`.env`, default 5, 0 = off), round the clock — a check reads today's mail
  only, so an order arriving after the day's last manual check used to be lost. `mailTick` in
  `server.js` calls `gmailRoute.checkMail` (the same function as the Check mail button; one check
  at a time) and, during 08:00–18:00, runs the filing round when a truck was saved. Only unseen
  emails go to OpenAI — same data as before, sent more often. If the extraction cannot run
  (OpenAI unreachable) the fetched emails are un-marked as seen (`imapMail.unmarkSeen`) and read
  again at the next check. Emails with plates that were not read as an order are kept for the day
  in `data/mail_missed_<date>.json` and listed on the dashboard ("Checking mail" row) until the
  operator presses "I have checked them" (`GET /gmail/last`, `POST /gmail/missed/clear`).
  Not yet seen live with a real new order arriving on the timer.
- [x] **A13 BUILT 2026-11-10 (not yet seen on a real filing):** `data/prk_filings.jsonl`, one line
  per filing attempt (batch, Process next, RUN PRK, and orders the A5 list check skipped): time,
  actor, outcome (saved / existing / blocked / failed / dry), order id, plate, cargo, PRK number
  and status, lot and owner, field read-back and AI check results, block reason, packaging
  warning, error, retried.
- [ ] **A13. Unified audit log** of every automated filing (order id, plate, PRK number,
  check result, timestamp) — this is a customs workflow.
- [x] **A14. Keep the server alive — BUILT 2026-11-11 (operator's OK).** `start-portsystem.cmd`
  runs the server in a loop: if it stops, it starts again after 10 seconds (tested by killing
  the process). Output goes to `server.log` / `server.err`. A file in the user's Windows Startup
  folder (`PortSystem.cmd`) runs it at logon with no window (S19); delete that file to undo.
  Limits: it starts at Windows **logon**, not at power-on (the PC has to log in); and every
  start logs KIPIS out, so a person still presses Open KIPIS and enters the MFA code.

- [~] **A21. Vessel lookup misses stock it should find.** *BUILT 2026-11-09 (causes 1–4 below),
  tested against the live stock reports, not yet in a live PRK run.* `stockCache.js` reads GBL +
  Helm AG Sheet3 (all-or-nothing: if one report fails, stock counts as unreachable), maps both
  product-column names, and adds a synonym pass from `config/cargo_synonyms.json` (operator
  editable, applied without restart). **Decision (operator, 2026-11-09): stock is the
  authority** — if the stock app is reachable and the cargo is in neither report, or every
  vessel has under 24 t, the run stops with the reason ("not found in either stock report…")
  instead of using `cargo.xlsx`; `cargo.xlsx` / `Instructions.xlsx` are used only while the stock
  app is down. Live check on today's orders: Amonio sulfatas → ULSAN, Karbamidas → HEINZ; three
  cargos now stop for the operator — `YARA BELA AXAN 27-04` (stock has `Yara Bela Axan N27,
  S3,7% (RSK)` on EASTERN VANQUISH; same product? → synonym), `Trigubas superfosfatas 0-46-0`
  (8 orders, in neither report — are the reports complete?), `Amonio salietra (N-34,4)`.
  **First live PRK run after the fix (2026-11-09):** ULSAN resolved from stock correctly, but
  KIPIS *Kroviniai* returned **0 rows for `Atgabenimo dokumentas` = ULSAN** even without the
  cargo filter — so the stock reports' vessel name does not find this cargo in KIPIS. The
  operator finds it by typing `amonio` in *Pavadinimas*, and the vessel is shown on the row.
  **Likely cause (from the page map):** the filler types the vessel into
  `Atgabenimo dokumentas` (`fAtgabenimoDokumentas`, the *arrival document* filter), but the
  vessel lives in **`Atgabenęs transportas (pavadinimas)`** (`fAtgTranspPavad`; rows show e.g.
  `Laivas SATURN J 9546174, S.Kristoferis`). It only worked before when an arrival document
  happened to contain the vessel name. Also the full order cargo text
  (`Amonio sulfatas (600) gran.`) is too specific for the *Pavadinimas* filter. **Checked by the
  operator 2026-11-09: `Atgabenęs transportas (pavadinimas)` = ULSAN does not find it either**,
  so the vessel field is not the (only) cause. **Seen in the operator's screenshot
  (2026-11-09), `Pavadinimas` = `amonio`:** the vessel is in the *Transportas* column
  (`Laivas ULSAN 1078092, Maršalo s.`); KIPIS cargo names are `AMONIO SULFATAS` and
  `Amonio sulfato trąšos (granuliuotos)`; four ULSAN lots. **Last documents are PTA/PRK — no
  IMP anywhere**, so the current IMP-based row rule (steps.md step 8) could never pick a lot
  here even with the right filters.
  **Selection rule given by the operator (replaces the IMP rule):** use only rows whose
  *Krauti/pakrauta į* is one of our two terminal storage places —
  `Saugojimo vieta — Vieta Ro-Ro ir generalinių krovinių terminalo sandėlis, Minijos g. 180` or
  `Saugojimo vieta — Vieta Konteinerių terminalo sandėlis, Perkėlos g. 8`. Sub-rows loading to
  `Autotransportas` / `Vagonai` are other trucks' and wagons' loads — ignore them.
  Planned search: *Pavadinimas* = a short cargo keyword (first word, e.g. `Amonio`), then keep
  rows whose *Transportas* contains the stock vessel, then apply the rule above.
  **New KIPIS search BUILT 2026-11-09** (see `steps.md` "Row selection"): cargo keyword in
  *Pavadinimas*, limit 500, vessel matched in *Transportas*, storage-place rule, lot marks.
  Tested against a replica of the operator's ULSAN screenshot — correct rows, existing PRK
  found for MLL371//RZ817, right storage row ticked. **Live run 2026-11-09 (MLL371//RZ817):**
  ULSAN from stock → keyword `Amonio` → 15 rows, 9 ULSAN ammonium sulphate → existing PRK
  `261109-005045-PRK (Patvirtintas)` found, nothing filed, order `done` with the number
  recorded. **Live run 2 (NYY603//ID290, Karbamidas):** HEINZ from stock → `Karbamidas` 0 rows
  → synonym keyword `Urea` → lot `260903-001557-L` "GRANULAR UREA 46% N IN BULK", the only lot
  → used unmarked → form filled → **field read-back PASSED** (incl. the transport-row check,
  so that locator works) → AI check falsely failed (see A1) → not saved, form left open.
  **Choosing between lots — answered (operator, 2026-11-09):** lot 4 (`260924-001330-L`) is the
  bagged lot **and** the one BPA agreed with the terminal to load first — often by phone, with no
  paper trail. Nothing in KIPIS or the stock reports shows this, so the machine cannot derive
  it: the operator's mark (A22) decides whenever more than one lot qualifies.
- [~] **A23. Confirm the chosen lot is the ordered cargo.** *BUILT 2026-11-09 with the new
  search (replica-tested):* only rows whose name passes `sameCargo` are considered; the old
  vessel-only retry is gone. When the cargo-name filter returns
  nothing, the filler retries with the vessel alone and takes the heaviest IMP lot — without
  checking that lot's cargo name. A vessel carrying two cargoes (stock shows ELECTRAMAR with
  NPK 11-11-21 and NPK 8-12-22) can get the wrong one. Read the row's cargo name and match it
  to the order (same matching as the stock lookup, incl. synonyms); no match → stop.
  Original finding: on the first live test
  (2026-11-09): order cargo `Amonio sulfatas (600) gran.` failed all three tiers with "No vessel
  found", although the cargo is in stock (ULSAN, `AMMONIUM SULPHATE`, Helm AG report, ~5 842 t
  at KKT). Four separate causes, all to fix:
  1. **`stockCache.js` reads only the GBL report** (`stock_gbl` Sheet3). The Helm AG report
     (`stock_helm` Sheet3) is never consulted by the PRK lookup — only by `syncCargo.js`.
  2. **The Helm report names its product column `Product Name`, not `Produktas`** (GBL), so
     adding the URL alone would still drop every Helm row. Packaging column also differs
     (`Įpakavimas` vs `Capacity`).
  3. **Lithuanian vs English names.** Orders say `Amonio sulfatas`, stock says
     `AMMONIUM SULPHATE`; none of the three match passes links them. Needs a cargo-name synonym
     list (LT ↔ EN, common spellings) kept as data.
  4. **`cargo.xlsx` goes stale silently.** `syncCargo` only adds cargo names it hasn't seen;
     it never updates the vessel of an existing row, so `Ammoniuim Sulphate` → RIX SPIRIT (an
     old vessel, per the operator) stays forever. Proposed: when the stock lists have no row for
     a cargo, an unattended run stops and asks instead of trusting `cargo.xlsx` (operator to
     confirm).
  Also seen: the order says 600 kg bags, the stock row says `BULK`. **Not a block** (operator,
  2026-11-09): bulk is often bagged internally without documents, so stock and KIPIS say `BULK`
  for cargo that ships packed. When order and stock disagree on packaging, the order wins.

- [x] **A22. Superseded 2026-11-10 by A27 (lots are chosen by owner).** *Was: v1 BUILT 2026-11-09
  (replica-tested, not yet live):* `src/core/lotMarks.js` + `config/lot_marks.json`; dashboard
  *Lots* panel lists lots a stopped run is waiting on (lot, KIPIS name, tonnes in storage, place,
  trucks already loading) with bagged/bulk + load order, shows marked lots, and has a manual
  "mark a lot" form for when a vessel is delivered. Rule: one lot → used; several → all must be
  marked, lowest load order of the order's packaging that still holds one truck wins; when it
  has less than a truck left the next one is used (**to confirm with the operator** — "clean out
  one lot first" may mean the remainder should be asked about instead). **Live 2026-11-10:**
  operator marked OSLO CARRIER 2 TSP (260417-000725-L) bagged, load order 1, leaving the
  ADAROSE and SEA CARRIER lots unmarked; added the rule that a lot marked load order 1 for the
  order's packaging is used while it holds a truck even with other lots unmarked (nothing can
  load before it). A run that picks a lot clears that cargo's "waiting for your mark" entry.
  Five TSP drafts filed from it. **Panel redesigned 2026-11-10** (operator: too much text, split
  by vessel): one card per cargo waiting → vessel (with the stock reports' rows: BB / Bulk /
  Off-spec, tonnes, KKT / RoRo) → one line per lot: lot · KKT/RoRo · tonnes · ▶ trucks loading ·
  [BB / Bulk / Off-spec] · [#] · Save. The select is preselected from the stock row in the same
  terminal with the closest weight (±10 %, `src/core/lotStock.js`); the operator still saves.
  New mark **Off-spec**: never loaded, takes no loading order. Marked lots are grouped by vessel.
  Seen on ULSAN AS: the Helm report holds 5 842 t bulk in KKT but only 54 t in RoRo, while KIPIS
  shows three RoRo lots (1 250 / 9 100 / 5 746 t) — those get no suggestion. Operator, 2026-11-09: most
  cargo reads `BULK` in KIPIS and the stock reports even when part of it is bagged; the bulk and
  packaged amounts are usually separate lots in KIPIS, but both may say bulk. The filler
  (step 8 of `steps.md`) picks the heaviest eligible IMP lot regardless, so a bagged order can be
  filed against the bulk lot, or the reverse. Needs a manual marking the operator sets once per
  lot (e.g. per shipment number in the dashboard), which the filler then uses to pick a lot
  matching the order's packaging. Unattended rule: if a vessel/cargo has more than one eligible
  lot and none is marked, stop and ask — don't guess. **Confirmed required 2026-11-09:** the
  right lot is both a packaging fact and an internal loading-order agreement with the terminal
  (often by phone), invisible in any system. A lot is identified by its shipment number
  (`Siuntos numeris`, e.g. `260924-001330-L`). Proposed v1: when a run stops on "several lots,
  none marked", the dashboard lists the candidate lots (number, KIPIS name, storage place,
  weight left, whether trucks are already loading from it) with a *Use this lot* button; the
  mark is saved per vessel + cargo + packaging and reused for later orders until the lot is
  empty or the operator changes it.

- [~] **A28. Several waybills for one truck — their weights add up.** *BUILT 2026-11-10 (tested
  on the real case; not yet seen on a new email).* MLL371//RZ817's email had two waybill PDFs
  (Važtaraštis-20/-21, 12,000 t each) and the AI extraction took 12 000 kg instead of 24 000; the
  operator amended the PRK in KIPIS. Fixed twice: the extraction prompt says several waybills for
  the same truck are summed; and without the model, `emailExtract.waybillWeightKg` reads each
  PDF's quantity ("(TRGATKAR501) t 12,000" → 12 000 kg) and a one-truck, non-bulk order with 2+
  readable waybills gets their sum when the extracted weight differs (logged). MLL371's order
  record corrected to 24 000 kg.
- [~] **A24. Bag size is hardcoded at 600 kg — wrong for 500 kg bags.** *BUILT 2026-11-09 for
  PRK filing:* `getBagKg()` reads `(500)` / `(600)` / `po 600 kg` from the order's cargo text;
  no size written → 600 (operator: 500 kg is rare but real). The AI check gets the bag size.
  Dashboard gross-weight helper still assumes 600. Seen live 2026-11-09:
  `Karbamidas (500) gran.` was filled as 40 bags / 24 040 kg gross; with 500 kg bags it is
  48 bags / 24 048 kg. Today's order texts carry the size as `(600)`, `(500)` or `po 600 kg`;
  `Gran Urea` carries none. Read the bag size from the order text (rule to confirm with the
  operator: what to do when no size is written). Same hardcode in the dashboard's gross-weight
  helper (Remaining gap #2). Blocks saving any non-600 kg order correctly.
- [~] **A25. Order cargo names vs the stock reports' names.** *BUILT 2026-11-09.* Operator: the
  stock reports at `http://192.168.1.146:3000/` are the list the office rechecks daily — take
  cargo names and vessels from there and keep updating from there. Done three ways:
  1. **Word match** (stock lookup pass 5, and KIPIS lot matching): every word of the order's
     name starts a word of the stock name — `YARA BELA AXAN 27-04 po 600 kg` → `Yara Bela Axan
     N27, S3,7% (RSK)` (EASTERN VANQUISH), `Gran Urea` → `GRANULAR UREA`. A grade formula in the
     order must also be in the stock name (else `NPK` alone matched every NPK). Two different
     products matching → stop, no guess.
  2. **`cargo.xlsx` refreshed from stock on every RECHECK** (`syncCargo`, which existed but was
     never called): adds new stock names and re-points every name still in stock at its current
     vessel. First run fixed 10 stale vessels (e.g. ammonium sulphate RIX SPIRIT → ULSAN, Axan
     KREETE → EASTERN VANQUISH, TSP 46 → SEA CARRIER / OSLO CARRIER 2).
  3. Synonym added: `Trigubas superfosfatas` = `TSP 46` (Helm AG: OSLO CARRIER 2, SEA CARRIER,
     ADAROSE) — 9 orders today. `Amonio salietra` is in neither report.
- [x] **A26. Superseded 2026-11-10 by A27: the vessel comes from the order's release or own lots.** *Was: BUILT 2026-11-09 (operator: marks
  decide):* `getVesselNames` returns every stock vessel with ≥ 24 t of the cargo; KIPIS lots on
  all of them are candidates, so with several lots the operator's marks choose across vessels
  (unmarked → stop and ask). The chosen lot's vessel goes to the AI check; the Lots panel shows
  and saves each lot's vessel. Live stock: TSP → OSLO CARRIER 2, SEA CARRIER, ADAROSE; NPK
  11-11-21 → SKAGENBANK, ELECTRAMAR. **Live run 3 (MFR324//NU551, Yara Axan, 2026-11-09):**
  EASTERN VANQUISH from stock, 40 bags → keyword `YARA` → the run sat for minutes: KIPIS
  returned a very large table and it was read row by row (with the browser's 50 ms slowMo).
  Fixed: the table is read in one browser call (3 300 rows in ~2 s in a replica), and a result
  at the 500-lot cap now stops the run ("some lots may be missing") instead of choosing from an
  incomplete list. **Live run 4:** `YARA` did hit the 500-lot cap → stopped, nothing filed.
  Operator: YARA is a company with many products — search `AXAN` (KIPIS's Pavadinimas filter
  matches anywhere in the name). Fixed: search words now go most-specific first — grade formula
  (`11-11-21`), the order's own words minus `broadWords` (`Yara`, `Bela`, `YaraBela`, `NPK`,
  `Gran`, editable in `cargo_synonyms.json`), synonyms' words, broad words last; a word that hits
  the cap is skipped for the next one. Axan → `AXAN`, NPK 11-11-21 → `11-11-21`. **Live run 5:**
  `AXAN` → 4 lots, one in our storage (`260801-000106-L`, EASTERN VANQUISH, 174 t) → form filled
  → read-back PASSED → AI check falsely blocked again (fixed, see A1). **Live run 6 — FIRST PRK
  DRAFT SAVED by the new code (MFR324//NU551, 2026-11-09):** `AXAN` → lot `260801-000106-L`
  (EASTERN VANQUISH, 150 t) → read-back PASSED → AI check PASSED → `Saugoti` → order `done`.
  Save itself not yet confirmed by code (A3) — **the operator checked the draft in KIPIS and
  confirmed it is correct.**
  **Operator decision, same day: `Originalaus dokumento numeris` stays empty** (it carried the
  plates). The filler no longer fills it (still waits on it as the form-loaded signal), the
  read-back checks it is empty, and the AI check is told it is empty on purpose. Was: The stock lookup picks one vessel
  (oldest discharge with ≥ 24 t) *before* KIPIS is searched, so the operator's lot marks only
  choose among that vessel's lots. TSP 46 sits on three vessels (OSLO CARRIER 2 picked, as
  oldest); if the terminal is loading from SEA CARRIER first, the run picks the wrong vessel.
  Proposed: search KIPIS for the lots of *every* stock vessel carrying the product and let the
  lot marks decide across vessels (several unmarked lots → stop and ask, as now). To confirm
  with the operator.
- [~] **A27. Lots are chosen by owner — replaces A22's bagged/bulk marks and A26's "every vessel".**
  *BUILT 2026-11-10; live the same day:* owners confirmed by the operator; 3 Linasagro TSP
  (Helm release → OSLO CARRIER 2) and 1 Agrokoncernas Urea (its Helm release → HEINZ, 500 kg
  bags) saved as 261110-003720/-003724/-003727/-003729-PRK; NGU792 (PRK) and LNF355 (VZT) found
  already filed and skipped. Agrokoncernas's own AS lot on ULSAN: KIPIS requires the receiver's
  country (Gavėjas → Valstybė), empty on that lot — operator: "Lietuva only". Now a per-company
  *Receiver country* setting (Lots & owners page), filled only when the field is empty, read back
  as the selected option. 5 AS trucks then saved from lot 260924-001330-L:
  261110-003786/-003789/-003791/-003792/-003794-PRK. Operator: a KIPIS
  lot is an ownership unit, not a packaging one — ULSAN's ~6 000 t lot is all Helm's, from both
  terminals (KIPIS says KKT), the other three are Agrokoncernas's; a lot holds BB and bulk
  together; KIPIS shows no owner; Agrokoncernas's own stock is on a list we do not get; off-spec
  often is not in KIPIS at all and is never loaded (dropped from the system). Helm and Yara sell
  to buyers (Linas Agro, Baltic Agro, …); Agrokoncernas loads its own cargo for local farmers
  (and also buys Urea from Helm). Built, one system for every client:
  - `src/core/owners.js` + `config/owners.json`: sellers (Helm, Yara) with their stock report and
    release list (Helm *release'ai* `/api/stock_helm_sheet4`, Yara *perdavimai*
    `/api/stock_gbl_sheet4`: buyer, product, vessel, what is left). An order's company → its
    buyer name in those lists (auto by name, e.g. Linasagro → "Linas Agro, AB") → the seller and
    vessel(s) of a release with a truck left. No release + company loads its own cargo → its own
    lots' vessels. Else stop. Live data: Linasagro TSP → Helm OSLO CARRIER 2 (1 878 t), Baltic
    Agro Axan → Yara EASTERN VANQUISH, Agrokoncernas AS → own lots, Transwina → to set (a
    forwarder; Rotogran has the Gran AS / Urea releases).
  - `src/core/lotRegistry.js` + `config/lots.json`: every lot a run or a KIPIS search saw, with its
    owner (confirmed by the operator) and an optional loading-order override. Owner suggested by
    weight: a seller's stock-report total for the product (all packaging, both terminals) ↔ the
    lot with the closest weight (±10 %); the vessel's other lots → the self-loader, only when a
    seller lot was matched (HEINZ Urea: one lot, report drifted → no suggestion rather than a
    wrong one). Lot choice: all candidate lots confirmed, else stop; the owner's lots by override,
    else already loading, else oldest; must hold one truck.
  - **Lots & owners page** (`/lots.html`, separate from the dashboard, which now only links to it
    with a count of what needs the operator): vessels → lots (lot, KIPIS name, tonnes, ▶ trucks
    loading, owner, #), Confirm per vessel; "Find lots in KIPIS" by cargo word (read-only);
    companies (buyer name, own cargo); the release lists. Everything editable any time. Vessels in
    no stock/release list are collapsed apart and not counted.
  - Still open: release remaining vs trucks already filed today (A7); per-buyer choice when two
    sellers release the same product (stops and asks today).
  - 2026-11-10, later: "Buys from" seller per company (Transwina → Helm: the seller's stock-report
    vessels with the cargo). Found and fixed: "Gran AS" matched GRANULAR UREA (the 2-letter "AS"
    dropped out of word matching, leaving "gran") — names with a 2-letter abbreviation now match
    by synonym only; "Gran AS" added to the ammonium sulphate group. Rule 6 widened: any recent
    document (PRK/VZT/KDA) on the truck's row, on any vessel, counts as already filed (LNF355//
    NR385 had a hand-filed VZT the PRK-only check missed). Axan: EASTERN VANQUISH's lot has no
    storage left in KIPIS, while the Yara report shows 126 t and Baltic Agro's release 102 t —
    to check with Yara / the terminal.
  - 2026-11-17: **"Not a buyer"** per company (operator: the terminal, stevedores and
    warehouses mail us but buy nothing; "Terminalas" was listed as a company to set). It is a
    setting (`notBuyer` in `owners.json`), not a delete, because the list is rebuilt from today's
    order senders. Marked companies fold into a "Not buyers" list with an undo, do not count
    toward "companies to set", and their orders stop (`resolveOrder`) until the truck's real
    company is named on the dashboard. `POST /lots/company/not-buyer`.

### To do — less operator interaction (audit 2026-11-10, in order)
From a full read of the code with one goal: the operator touches the system only for Pateikti,
Send and the KIPIS MFA code.
- [x] **S1. Mail checked by the server** — built 2026-11-10 (A12, D1 reversed).
- [x] **S2. "Possibly missed" emails stay on the dashboard** — built 2026-11-10 with S1.
- [x] **S3. Alerts (A17) — built 2026-11-11, in the browser.** The tab title carries the count of
  things waiting ("Needs you" trucks, senders to confirm, KIPIS logged out). With the **Alerts**
  button on (remembered per browser; the click is what lets a browser play sound), anything newly
  waiting gives a two-tone sound, a sticky toast and — where the browser allows it (localhost or
  https) — a desktop notification. Works only while the dashboard tab is open; nothing reaches a
  phone. Not yet heard by the operator.
- [x] **S4. Fixing an order resumes it (A15) — built 2026-11-11.** A failed filing records why it
  stopped (`order.lastFailure.kind`: `transient` / `data` / `after-save`). `POST /set-cargo` puts
  a failed order back to `ready` (`orderStore.requeue`) and starts a filing round — never one
  that failed after Saugoti or already has a PRK. Trucks that failed before this change have no
  `lastFailure` and still need "Try again".
- [x] **S5. Stopped trucks retried in a later round (A10 remainder) — built 2026-11-11.**
  `retryStopped` at the start of each automatic round: `transient` failures only, 10+ minutes
  after the failure, at most twice per truck. Rules tested on a throwaway day file; not yet seen
  on a real KIPIS hiccup.
- [x] **S6. Yesterday's open trucks on the desk — built 2026-11-11.** `GET /pipeline` adds
  yesterday's orders that have a PRK and are still `drafted` or `submitted`, tagged "from
  yesterday". An order id starts with its day, and the order store now finds the day file from
  the id (`dateOf`), so Send email and Mark done work on them. Not carried: yesterday's trucks
  that never got a PRK, and bulk trucks.
- [x] **S7. Faster rounds — built 2026-11-11.** The 15-minute round is now a one-minute
  `shiftTick` (08:00–18:00): a ready truck is filed within a minute of KIPIS being free (seen
  live: the round ran one minute after login), and the Pateikti watch reads the PRK list every
  5 minutes while drafts wait. Before, a truck waited up to 15 minutes after a KIPIS login.
- [~] **S8. Dispatch email made ready when Pateikti is seen — built 2026-11-11, not yet seen
  live.** `prepareDispatches` in the shift tick fetches the PRK PDF of every `submitted` truck
  into memory (never to disk, D10), so Send email opens at once without waiting for the KIPIS
  window. Sending stays the operator's click (D11). No truck was in `submitted` to test it on.
  Seen the same day: JMR442//HF039 went order 10:40 → draft 10:41 → Pateikti and the email sent
  by hand from the mail program → closed by the terminal's copy 10:50, without the dashboard's
  Send.
  **Operator, 2026-11-11: the emails are usually sent from Outlook today; the goal is to send
  them from the dashboard.** So the dashboard's Send has to be the quicker way.
- [x] **S20. Send email appears right after Pateikti — built 2026-11-11. Seen live the same day:
  MOB272//PS118 moved to submitted by the read "after your Pateikti" and its PDF was in memory
  within two minutes (S8 seen live too).**
  First full run through the dashboard, 2026-11-11: draft 10:36 → operator's Pateikti 11:03 →
  Send from the dashboard 11:16 → closed by the terminal's copy 11:21. The operator's only
  actions were Pateikti and Send. The
  Send button used to appear only after the next PRK-list read (up to 5 minutes, plus the
  3-minute wait while the operator uses the KIPIS window) — long enough to send from Outlook
  instead. The page guard now notes the operator's own Pateikti click (`__kipisPateiktiAt`;
  it is never blocked — only automation's clicks are), and the shift tick reads the PRK list as
  soon as the KIPIS window has been still for 30 seconds, then fetches the PDF (S8). Expected:
  Send email on the dashboard one to two minutes after Pateikti. Guard tested on a blank page:
  automation's click blocked, the operator's click goes through and is noted.
- [x] **S9. Bulk trucks: file the PRK by itself once the weight is entered — built 2026-11-11.**
  Owner: "after the Gate pass step there is no next step where it gets the loaded weight from the
  user and continues with automatic PRK, then prints the needed docs." Bulk route on the desk:
  Order · Gate pass · **Weight** · **PRK** · Print · Done. Once the loading is ordered (email sent
  from the dashboard, or the terminal's gate-pass copy) the truck is in "Needs you" with
  **Enter the loaded weight**: a kg box + **File PRK** (Enter works too). `POST
  /order/loaded-weight` writes it as net **and** gross (bulk has no bags — the filer would
  otherwise add 1 kg per 600 kg) to the order and to today's Excel row the filer reads, sets
  `loadedKg`, puts the truck back in line (`setLoadedWeight` → `ready`) and starts a round. The
  queue now uses one rule, `orderStore.isFileable`: ready, and for bulk only with `loadedKg` — a
  weight typed earlier in "Fix order" never files a PRK before loading. Then as for bagged: draft
  → the operator's Pateikti → **Print** (PRK × 2, one for the driver, + CMR/važtaraštis) → Done.
  The dispatch email step is not repeated for bulk (the loading order was the email).
  **Limits:** the weight is refused for a truck not in today's orders file (yesterday's bulk truck
  — its PRK must be filed by hand); while the operator works in the KIPIS window the automatic
  round waits (3 min rule) — the shift tick or "File now" files it.
  Checked: rules on throwaway data (7 cases); the endpoint refuses 5 kg and a bagged truck;
  NRN729//OZ416 shows the weight step on the desk. Not yet run end to end on a real loaded truck.
- [x] **S10. KIPIS opened by the server — built 2026-11-11.** During the shift, if the KIPIS
  window is closed or logged out, `shiftTick` opens it and types the login; only the MFA code is
  left for a person (`KIPIS_AUTO_OPEN=false` in `.env` turns it off). One login at a time
  (`openKipisOnce`, shared with the button). Seen live after a restart: KIPIS came back logged in
  with no code asked. Not yet seen: a real logout with the MFA prompt.
- [x] **S11. Start with Windows, restart after a crash (A14)** — built 2026-11-11, see A14.
- [ ] **S12. Driver check-in and plate change (A16 + A20).**
- [ ] **S13. Trust a whole company domain** instead of one address at a time — operator's
  decision (sender addresses can be forged).
- [~] **S14. Clean-up.** Legacy `POST /run` removed 2026-11-11. Still open: file from the order
  record instead of the Excel row.
- [ ] **S15. Browser login for staff (D5).**
- [x] **S77. Business data out of git (owner's decision, 2026-12-08).** The repo is being cloned
  on another PC for the website build. `config/*` (except `cargo_synonyms.json`),
  `Instructions/` and `.claude/settings.local.json` are now git-ignored and were stripped from
  the 10 commits not yet pushed. They stay on this PC; copy them by hand to another machine.
  Versions pushed up to 2026-11-13 are still in GitHub history.

#### Found in the live run of 2026-11-19
- [x] **"Ats.:" replies are the same thread — fixed 2026-11-19 (needs a server restart).**
  Agrokoncernas sent KCR198//NL033 (126797, filed and done), then replied twice with subjects
  "Ats.: Transportas: …" and "Ats.: Ats.: Transportas: …". The thread rule only stripped `ATS:`,
  not Lithuanian Outlook's `Ats.:` with a dot, so each reply became a new order: 2026-11-19-005
  (closed on the existing PRK 261119-000938, Patvirtintas) and 2026-11-19-006 (failed: the
  reply had no cargo or weight). `threadSubject` (`orderStore.js`), `threadOf` and `isReply`
  (`gmailRoute.js`) now allow an optional dot after RE/FW/ATS/PERS/AW/SV, so these replies fold
  into the first order and the withdrawal rule sees them as replies too.
  A reply folded into an order never blanks it: cargo, weight and the unloading place are only
  filled when empty (order store and Excel row). The one thing a reply did replace was the email
  cache entry under the plate (the original order email was lost from it); `saveEmailData` now
  keeps the replaced email under `<plate>#<messageId>`, so `findByMessageId` still finds each
  order's own email.

#### Found in the live run of 2026-11-11
- [x] **S16. Earlier trips no longer block a new order — built 2026-11-11 (operator's
  decision, Rule 6 amended in `KIPIS_skills/RULES.md`).** MOB272//PS118 loaded on 2026-11-10
  (PRK 261110-002973, Užbaigtas) and was ordered again on 2026-11-11; the 2-day look-back
  matched yesterday's PRK and closed today's order with no PRK. Now a document dated before the
  order's own day that shows the truck already loaded (a VZT/KDA, or a PRK that is Atliktas /
  Užbaigtas / Anuliuotas) is the earlier trip: `listedPrkFor` in `server.js` (list check) and
  `earlierTripDoc` in `navigateToCargo.js` (lot check). Same-day documents and earlier-day PRKs
  still in Ruošiamas / Pateiktas / Patvirtintas block as before. Seen live: the order was
  reopened and filed by the next round — draft 261111-002125-PRK saved.
- [x] **S21. Things that are not plates no longer become trucks — built 2026-11-11.** UHB's
  "Release 291568" loading table had a second row with no truck yet, only an ID number; the
  model returned `02513238` as that truck's plates and it showed as a second bulk truck (operator
  spotted it). `aiExtract.normalizeOrders` now keeps a token only if it has letters and digits
  (Cyrillic allowed — Ukrainian plates), is 4–10 characters, has fewer than 6 digits, and is not
  a container number; "JMV 187" written with a space is joined back first. Also dropped now:
  `LP-154702`-style document numbers and `BENZ`, which rode along as extra plates
  (`BENZ//JZG061//HP913//LP-154702`, 2026-11-11). Run against all 941 plate tokens stored since
  July: only non-plates were dropped. Not changed: the model still decides what is a truck row;
  a row with no truck number is simply not an order until an email names the truck.
- [x] **S22. The dispatch-email window shows the text at once — built 2026-11-11.** The operator
  saw an empty window for 5–10 s after "Send email" / "Order loading" and thought the email
  was being written by AI. It is not (the text is a template); the wait was the PRK PDF fetched
  from KIPIS (about 8 s when not already in memory, e.g. after a restart) plus the inbox check
  for a hand-sent copy (about 1.3 s). `GET /dispatch/preview?quick=1` now returns the text
  without either (about 0.1 s); the dashboard shows it, says it is getting the PDF, then asks
  again for the PDF and the warnings. Send stays off until that second step is done. Timed on
  MOB272//PS118 and NCB196//LR111; the owner confirmed it in the browser (2026-11-11).
- [x] **S23. Dark theme and Lithuanian — built 2026-11-11 (owner's request).** A switch in the
  bottom-left corner of both pages: ☾/☀ flips the theme at once; EN | LT reloads the page in the
  other language. Both are remembered per browser (`localStorage` `theme`, `lang`); default is
  light and English. `public/i18n.js` holds the switch and the Lithuanian text (English text is
  the key, `I18N.t()`); `ui.css` has a `[data-theme="dark"]` colour set (new `--bar` and
  `--warn-ink` variables replace fixed colours). Translated: everything the two pages write
  themselves, and the server's fixed messages (KIPIS not open / logged out, already running,
  …). **Stays English:** messages the server builds from live data (most "not filed" reasons,
  order notes, `/lots/data` warnings), and the dispatch email text, which goes to the terminal.
  Checked in the browser by Claude (LT + dark on both pages, no script errors). Owner: "pretty
  good" but Lithuanian too bunched up → spacing pass: top bar stays on one line from 1366 px
  (search box shrinks first, brand subtitle hidden under 1500 px), wider route column with
  smaller letter-spacing on the step names, side column 300 → 320 px, balanced wrapping on
  status labels, and shorter LT titles/buttons in "Runs by itself" (e.g. "Juodraščių šalinimas",
  "Šalinti visus"). Measured at 1366 and 1920 px in LT and EN; owner confirmed it in the browser (2026-11-11).
- [x] **S24. A closed truck came back as a second order — fixed 2026-11-11.** UHB sends an
  updated table for the day that still lists trucks already ordered. The operator closed
  NCB196//LR111 (`Mark done`) and a second NCB196 order appeared at once. Cause:
  `orderStore.syncFromExcel` (run on every `/pipeline` load) links each Excel row to the
  *latest* cached email naming the plate (the updated table), so its key differed from the
  order's, and once the order was closed the "open truck blocks a repeat" rule no longer held.
  The Excel has one row per plate per day, so the sync now skips any plate that already has a
  record today. Checked: a `/pipeline` load after the restart created nothing. The duplicate
  (2026-11-11-022) was closed with Mark done at the owner's request.
  **Owner's decision (2026-11-11): same sender + same subject = same truck.** An updated table
  that arrives *after* a truck is closed no longer makes a second order: `ensureOrder` returns
  the closed record when the sender address matches and the subject matches once
  Re:/Fw:/Fwd:/AW:/SV:/ATS:/PERS: and leading punctuation are dropped. A different subject from
  the same sender, or another sender, still counts as a new trip. Run against all 16 day files:
  of 25 same-day repeats, none that the rule now merges ever got two PRKs. Caveat: Rotogran keeps
  one thread ("Re: MOP imonei Rotogran") all day, so a real second trip of the same truck in that
  thread would be missed; none in the data so far.
- [x] **S25. Delete our leftover drafts for trucks finished on another PRK — built 2026-11-11
  (owner's request).** Colleagues often file their own PRK for a truck PortSystem already
  drafted; the terminal's copy of their dispatch email closes our order (`drafted → done — PRK
  confirmed by terminal@bpa.lt`) and our `Ruošiamas` draft is left in KIPIS until the 2-day
  cleanup. The "Juodraščių šalinimas" row now lists those trucks with a **Delete these** button
  (confirmation lists plate + PRK). Gates: PortSystem saved the draft; order `done`; email
  proven (dashboard Send or terminal copy); KIPIS's Ruošiamas list and the document header
  still say Ruošiamas right before Šalinti. Any age, today's included. The order stays `done`
  (not `cancelled`); audit log as for every Šalinti; KIPIS reason "nepanaudotas juodraštis
  (krovinys įformintas kitu PRK)". Rule 7 amended. Code: `prkDelete.finishedDrafts` /
  `sweepFinished`, `GET /prk/finished`, `POST /prk/cleanup-finished`, `prkNumbersFiled` now
  returns `emailed` and the recorded KIPIS status. First list: JJJ792//ZN358, NHA730//ZN525
  (2026-11-10), JMR442//HF039 (2026-11-11). **First run (owner, 2026-11-11):** JMR442's draft
  deleted (audit log, order stays done). JJJ792's and NHA730's were not in KIPIS's Ruošiamas
  list: a colleague had submitted *our* drafts (Atliktas / Užbaigtas), but the orders had
  closed before the Pateikti watch saw it, so our records still said Ruošiamas and the line kept
  listing them. Fixed: the run now reads (read-only, universal search) the real status of any
  listed draft KIPIS no longer shows as Ruošiamas, records it, and reports it as "already used,
  kept". The two stale records were corrected by hand from KIPIS's answer.
- [x] **S26. Dispatch emails carry the BPA signature — built 2026-11-11 (owner's request).** The
  emails ended in a bare "Pagarbiai, UAB "BPA"". Now they end in the office's own Outlook
  signature (taken from Gordey Sebastjanovic's, quoted in the terminal's reply threads) without
  a person's name: "Pagarbiai,", the BPA logo, UAB "BPA", S.Daukanto str. 37, LT-92229 Klaipeda,
  tel +370-46-355770, mobile +370-641-81754, e-mail terminal@bpa.lt, www.bpa.lt — Calibri,
  links in Outlook blue. The email is now HTML with a plain-text copy; the logo
  (`public/bpa-logo.png`, 123×45) is embedded (Content-ID), not linked; the PRK PDF stays a
  normal attachment. The signature is added at Send (`dispatchEmail.withSignature`), so the
  editable text no longer has the closing lines; the send window shows it under the text
  ("Parašas (pridedamas siunčiant)"). Checked: a built message parses back with text + HTML +
  inline logo + PDF and no personal name; the window shows it with the logo. Owner approved the
  look in the send window (2026-11-11). Not yet seen in a recipient's mail client — the next
  real Send is the first.
- [x] **S27. The release number on the važtaraštis before printing — built 2026-11-11 (owner's
  request).** "For us and the client to know which release it belongs to." The važtaraštis comes
  as a PDF with the order email (Agrokoncernas "Važtaraštis-N.pdf", Linas Agro
  "LAV…PackSlip_….pdf"); without one the office issues its own CMR in Avilda (CMR: owner will
  send examples — not built). Owner's decisions: stamp the PDF (new npm package **pdf-lib**
  1.17.1, MIT, approved); one line below everything else; Helm prints "Release N", Yara all three
  numbers (Invoice, Delivery, Contract). The release lists (`owners.fetchReleases`) now keep
  those columns. `src/core/releaseStamp.js`: the order's release(s) from its recorded release
  line (`loadsFrom.releaseKey`) or, unfiled, from company + cargo; own cargo has none. Before
  stamping it reads the PDF (pdfjs-dist, already present via pdf-parse): a release already on it
  — as a whole number token, dashes ignored (Linas Agro prints "Krovos numeris 2282853" for Helm
  228285-3) — leaves it unchanged. Order window: per PDF attachment "✓ … already on it" + Print,
  or "Print with Release N" (one button per release when the order could be on more than one —
  Linas Agro's TSP line holds 228285-3 and 256589; the waybill decides, not a guess). In memory
  only, opened in the browser for printing; nothing saved (like D10). Checked: MML743's
  važtaraštis gets "Release 273870" under the last line; NGZ189's is found to carry 228285-3;
  LLE718 (own cargo) gets none. **Limit:** the order window finds the source email only for
  today's orders (`emailCache` is per day), so yesterday's trucks show no attachments.
  From the owner's CMR examples (Avilda printouts, scanned): the office already types the release
  into CMR box 5, Yara as "Inv 0620860510 / DL 697302240 / Kont 30289178". Hence (1) the
  "already on it" check ignores leading zeros, (2) Yara's line is now written the office's way,
  "Inv. … / DL … / Kont. …" (Helm stays "Release N"). Tested against that box-5 text.
  **Fix 2026-11-30 — printouts cut at the top.** Owner: on paper the text sat slightly higher
  and the tops of the letters were cut. Screen showed no difference. A print test (same
  waybill: original / pdf-lib re-save / NZS819 original vs PortSystem's copy) showed only the
  re-saved files print cut, even with nothing added (NZS819 already carries 256589). Fix: (1)
  `cmr.printPack` returns a single document's own bytes, no re-save; (2) `releaseStamp.stamp`
  adds the release as a PDF **incremental update** (`appendStamp`): original bytes untouched, a
  new version of the last page + font + two content streams + xref section appended. Falls back
  to the old full re-save (logged) for xref-stream or encrypted files. The merged "Print pack"
  (CMR + PRK in one file) still re-saves. Checked: NZS819 is sent byte-identical to the email
  attachment; MPF877's original bytes are kept and "Release 273870" renders under the last line.
  Owner confirmed: no longer cut. But still higher than the same file printed from the email —
  Chrome fits the page to the printable area (owner's test: "Actual size" in Chrome's print
  window matches the email print). So every waybill PortSystem serves (`prepareWaybill`, stamped
  or not) now gets `/ViewerPreferences /PrintScaling /None` in its catalog, appended the same way
  (incremental update; a file that cannot be appended to goes out as it came). Checked: NZS819
  and MPF877 served with it, original bytes kept. **Not yet confirmed on paper.**
- [x] **S28. PortSystem prints the CMR instead of Avilda — built 2026-11-11, layout approved by the
  owner; first real CMR not printed yet.** For a
  truck with no važtaraštis attached, the office issues a CMR in Avilda, which prints straight to
  paper. Owner: "print out the same style CMRs instead of Avilda — fill in all the data". Owner's
  decisions: (a) sender / consignee / place of delivery / carrier come from a table filled once
  **per release**; Agrokoncernas is the exception — new farmers' addresses come in the order
  email, so PortSystem pre-fills from the email; the operator always checks before printing;
  (b) the corner number is free-form — initials + date + series, e.g. D111101 / A111102;
  (c) Avilda keeps a register of issued CMRs, so PortSystem keeps its own; (d) box 10 (customs
  statistical number, e.g. 31052090) from a table per product; (e) new npm package
  @pdf-lib/fontkit approved, to print Lithuanian letters in Arial. Layout to match the owner's
  examples (`Y:\Scaner_Agensy\CMR templates.pdf`, 27 boxes, A4).
  **Step 1 done (2026-11-11):** `src/core/cmrPdf.js` draws the whole form on blank A4 (all 27
  boxes, bilingual labels, grey CMR mark, corner number) and fills it — positions taken from the
  owner's scan, Arial embedded (@pdf-lib/fontkit 1.1.1 installed). A sample with the data of the
  owner's KPG386/IA976 example was sent for a side-by-side check; the owner approved it.
  **Step 2 done:** `src/core/cmr.js` + `config/cmr.json` + `public/cmr.html`.
  - *Data* (`config/cmr.json`): settings (corner-number prefix "B", "Surašyta KLAIPĖDA", box 13 and
    18 texts, loading place per terminal), sender per seller, parties per release (consignee,
    place of delivery, carrier, buyer), parties per company for own cargo, customs codes per
    cargo name. Seeded only from the owner's two CMRs: Yara's sender; Scandagra (Šilutės
    sandėlis) and Baltic Agro (Pakruojis) releases; 31052090 (YaraMila NPK 10-13-25), 31052010
    (NPK 18-11-13). Ro-Ro's loading place set the same as KKT's (Minijos 180) — the owner's CMR
    for a truck our routing calls Ro-Ro (LNV103) says KKT; correct once in the window if wrong.
  - *Pre-fill* (`draftFor`): the order's release (picker when it could be several); saved parties
    for that release, else the same seller's sender and the same buyer's last delivery place;
    own cargo (Agrokoncernas) reads "Iškrovimo vieta / Pristatymo adresas" from the email text,
    then from the attached važtaraštis; goods "N big bags - trąšos <cargo>" + "Netto N kg" (bulk:
    "Birios trąšos … (palaidas)"); gross = recorded gross or net + 1 kg per bag; customs code by
    cargo name (NPK formula / words); driver from the day's Excel; number B+MMDD+series.
    Box 16 (carrier) is empty by default: in the examples it is the carrier's own stamp.
  - *Window*: the order window's **CMR** button → every box editable, a yellow line naming empty
    must-haves, "remember … for this release / for <company>" (on by default), **Print CMR** →
    PDF in a new tab. Printing writes `data/cmr_register.jsonl` (everything printed) and saves
    what was confirmed (parties, seller's sender, loading place, customs code). A number already
    in the register is refused.
  - *Register*: `/cmr.html` (top menu "CMR register"), searchable, "Print again" redraws any CMR
    exactly as printed.
  Checked: LNV103's pre-filled CMR equals the owner's Avilda example 1 box for box (printed once
  as TEST-LNV103 with "remember" off, the test line then removed from the register);
  MOB272 (own cargo) picks its delivery place from the važtaraštis; MML743 (Helm) opens with
  sender / place of delivery / customs code flagged empty — Helm's sender has to be typed once.
  A truck with two releases (KPG386) needs one CMR per release: pick the release, edit the goods.
  **2026-11-13 — goods and weight brought to Avilda's style** (owner, comparing Avilda's CMR for
  HBU731 with ours B111301): goods are three lines — "26 big bags NPK TRĄŠOS" (count under box 6/7,
  kind under 8/9), the product line "YaraMila NPK 18-11-13, 600 kg BB" (indented), "Netto 15600 kg"
  (further in); the ruled lines start below them. Gross weight prints "15626,00". The product line
  the operator prints is remembered per cargo (`config/cmr.json` → `goodsNames`), so Avilda's
  extras like "(7)" / "(UKI)" are typed once. Reprints of older CMRs also get the new weight style.
  Box 3 is split over its three rows the same day (owner's go-ahead): a one-line
  "UAB Baltic Agro, Pramonės 11, Pakruojis" opens as place / address / extra in the CMR window
  (only when the address and extra fields are empty, so a layout the operator saved is kept).
  Still different from Avilda: box 21 prints "KLAIPĖDA" (Avilda "KLAIPEDA").
  **2026-11-16 — one set of formatting rules for the whole sheet** (owner: "more consistent and
  generally more professional"; not yet looked at by the owner, server not restarted). Found on
  zoomed renders: a long sender line ran into the title block; lines of one box shrank to
  different sizes; a 4th/5th goods line was crossed by the ruled lines; small labels overlapped
  each other and the next box number; stat. number and gross weight sat on different heights.
  `cmrPdf.js` now draws by named rules — every value 9.5 pt, 18 px inside its box, 5 px above
  its rule; a box too full is set smaller as a whole (not under 7 pt) and nothing leaves its
  box; labels one size and leading, fitted to their column; three line weights. Goods: the count
  under box 6, every description line from one edge under box 7 (this replaces Avilda's
  staggered indents), long lines run on to the next row, ruled lines only below the text; stat.
  number and gross weight on the first row. Box 16 carrier left-aligned like every other box
  (was centred); box 3's third row lines up with the two above; a long box 5 list wraps to
  three short lines. `cmr.js`: bulk first line is "BIRIOS NPK TRĄŠOS" (was "Birios npk
  trąšos (palaidas)"); a remembered product line takes the truck's own bag size (none for
  bulk); names and addresses are tidied ("g.4" → "g. 4", comma spacing). Reprints of older
  CMRs are drawn by the new rules too. Checked on B111601, a bulk sample and a long-text sample.
  **2026-11-16 (later) — checked against the office's own CMRs in the mailbox** (owner: compare
  with the CMR PDFs sent from terminal@bpa.lt and adjust). Read: the Avilda PDFs and scans of
  2026-11-04…12 — Yara → Baltic Agro (NORDLAND NPK 10-24-24, bagged: DJ0411-1, D110502/04,
  A111101, DJ1111-1, D121102/06) and Helm → Rotogran (ULSAN ammonium sulphate, bulk: G1110-02,
  DJ1211-5). The end-of-day "SULFATAS" scans are Agrokoncernas važtaraščiai, not CMRs. Changed:
  - *Corner number* — it was drawn 10 pt from the paper's edge, inside the strip printers leave
    blank, so it did not come out on paper. The whole form now sits 13 px lower (`TOP` in
    `cmrPdf.js`), as Avilda prints it, and the number is 29 pt from the edge. New format (owner):
    **AI + YYMMDD + "-" + series**, e.g. AI261116-01 (`settings.prefix` "AI", `nextNumber`; the
    next number follows the day's highest).
  - *Loading address follows the terminal the dispatch email goes to* (**owner's rule,
    2026-11-16**): KKT — Perkėlos g. 8, Ro-Ro — Minijos g. 180 (`settings.loading`; the place name
    is "Klaipėdos konteinerių terminalas" for both). It is fixed in `config/cmr.json`: printing
    a CMR no longer saves the loading place (an edit in the window applies to that CMR only). A
    per-release address, tried earlier the same day, was removed. The office's own CMRs do not
    all follow the rule: ULSAN AS for Rotogran (emailed to KKT) says Minijos g. 180, and NORDLAND
    NPK 10-24-24 said Perkėlos g. 8 while `terminals.js` routed it to Ro-Ro. **Owner, same
    day: NORDLAND NPK 10-24-24 is KKT** — added to `KKT_RULES` (vessel NORDLAND + cargo
    10-24-24), so its dispatch emails now go to the KKT list, its CMR prints Perkėlos g. 8 with
    1 paper copy, and KKT gets the CMR by email. The Rotogran difference stands: the rule wins.
  - *Bulk* as the office writes it: the release number as the mark under box 6 (Helm; a first
    goods line that is only a number is drawn there), then "Bulk (birios trąšos) - <product>",
    no Netto line; box 13 "Cargo not damaged/Krovinys nepažeistas" (`settings.instructionsBulk`).
    This replaces the morning's "BIRIOS TRĄŠOS". Bagged lines are unchanged (owner's 2026-11-13
    style; Avilda writes "40 big-bags- trąšos …" on one line).
  - *Box 20* is now filled and editable: "Reiso Nr. / Shipment No.: S-…" from Baltic Agro's order
    email (`shipmentFromText`; only the number is taken; with several in one email, the one above
    the truck's plates). `/cmr/draft` reads the email text for every truck for this.
  - *Box 3*: an unloading place that is only a street address on a release's truck ("Taikos pr.
    108B, LT-51165 Kaunas") prints the buyer on the first row and the address under it.
  - *Saved from those CMRs* (`config/cmr.json`): Helm's sender (HELM AG, Nordkanalstrasse 28,
    20097 Hamburg, Germany) — closes "Helm's sender has to be typed once"; Yara's lines in the
    office's order (company code last); release 282211 → UAB Rotogran (code 305636126, Taikos pr.
    108B, Kaunas); release 620860207 / 697212762 / 30289933 → UAB Baltic Agro
    (Pramonės 11, Pakruojis as the fallback place); customs codes 31052090
    (YaraMila NPK 10-24-24) and 31022100 (ammonium sulphate); product lines "YaraMila NPK
    10-24-24(7), 600 kg BB (UKI)" and "Amonio sulfato trąšos (Granuliuotos)".
  Checked without printing (nothing written to the register): KUT281/OB089 and NND844/ID598
  pre-fill box for box like Avilda's D121106 and the Rotogran CMRs, apart from the choices above
  and box 21 "KLAIPĖDA". Not known from the mail: Urea's and Axan's customs codes, Helm's other
  buyers. Not yet printed on paper with the new number position.

  **2026-11-17 — the CMR file is the CMR alone, 1 copy (owner).** Owner: check that the CMR PDF
  no longer includes the PRK and holds 1 copy. It did not: **Print CMR** (`POST /cmr/print`)
  returned CMR × 5 (Ro-Ro) / × 1 (KKT) followed by the PRK. Now it returns only the CMR
  (`sendPack(…, 'transport')`), and `cmr.copiesOf` gives 1 copy of everything for every terminal,
  so the Print step's **Važtaraštis / CMR** and the truck window's **Print pack** also hold 1 copy
  of the CMR / važtaraštis (Print pack still adds the PRK × 1; the PRK button prints it alone).
  More paper copies (Ro-Ro needs 5) are set in the print dialog. Dashboard texts and LT
  translations changed with it. This replaces the 2026-11-11 "Ro-Ro 5 / KKT 1" rule above.

  **2026-11-19 — even lines (owner: "the lines are uneven and it looks messy").** GitHub has no
  CMR generator worth taking over (a handful of 0-star hobby forms; the hosted ones — Impargo,
  PDF Generator API, Odoo modules — are not ours to run). Fixed in `cmrPdf.js`:
  - every box's writing lines are evenly spaced (21 px; 18: 20 px; goods: 13 rows down to the
    frame) and the last row is the box's own frame — the writing lines that ran 5–7 px above a
    frame (boxes 1, 4, 13, 15/20, 21, the goods) read as double lines and are gone;
  - boxes 3 and 17 rule at the same heights; box 15/20's line no longer crosses the divider;
  - the goods box is ruled on every row (it was ruled only below the third);
  - writing lines are solid black 0.3 pt (grey was halftoned by laser printers into broken
    lines) and every line is snapped to ¼ pt, so equal lines print equally thick;
  - empty lines inside a party's block (box 1, 2, 16) are closed up; a delivery address too long
    for its row wraps onto the free third row instead of shrinking box 3.
  Checked on screen (rendered with pdf-parse + canvas, already installed). Not yet on paper.
- [x] **S29. Print pack, CMR to KKT by email, truck log — built 2026-11-11 (owner's request).**
  Owner's rules: CMR — Ro-Ro **5 paper copies**, KKT **1** (our archive) and KKT also gets it **by
  email**; PRK — **1** copy for our archive, **2** for bulk (one goes to the driver); print the CMR
  "immediately, along with the PRK".
  - *Print pack*: **Print CMR** now opens one PDF: CMR × 5 or × 1, then the PRK × 1 or × 2
    (`cmr.copiesOf`, `cmr.printPack`, server `sendPack`). The PRK comes from memory or from KIPIS
    (read-only "Spausdinti", `prkPdfFor`); not submitted yet / KIPIS busy → the pack has the CMR
    only and the message says why. The truck window lists its CMRs and has **Print pack** (its
    latest CMR + PRK) — also for yesterday's and older trucks, from the log.
  - *KKT email*: when the dispatch email goes to KKT and the truck has a CMR, the latest one is a
    second attachment (`buildMime` takes several); the send window shows "CMR … goes to KKT too"
    or warns that there is none (Send is not blocked — a truck with a važtaraštis needs none).
    Ro-Ro emails never carry it. The dispatch log records the CMR number.
  - *Truck log*: `/log.html` (menu "Truck log" / "Žurnalas"): every order of any date range up to
    a year — plates, company, cargo, net, vessel, PRK + status, when and where the email went,
    CMRs, state — searchable, a click shows its history with Print pack and its CMRs, "Download for
    Excel" (CSV). Read straight from `data/orders_state_<date>.json` (`GET /log`).
  - *Keeping a year*: nothing in PortSystem deletes those day files (oldest order file 2026-07-29,
    oldest data 2026-04-07). Size measured 2026-11-11: all data 3.9 MB, a busy day 100–260 KB, so
    roughly 50–100 MB a year; 166 GB free on C:. **Do not add a cleanup that deletes day files
    younger than a year.** Risk not covered: everything is on this one PC's disk — no backup.
  - Menu links have short Lithuanian names (Partijos, CMR, Žurnalas) so the bar fits at 1366 px.
  Checked: log 2 days = 89 trucks (0.1 s), a year = 440 (0.05 s), > 1 year refused; Ro-Ro pack for
  LNV103 = CMR × 5 + PRK × 1 (7 pages, PRK from KIPIS in 8 s); a KKT email built (not sent) carries
  PRK + CMR; the TEST CMR was removed from the register afterwards.
- [x] **S30. The Print step: Email → Print → Done — built 2026-11-11 (owner's request).** "Another
  step after EMAIL and before DONE, which is PRINT. It suggests documents for printing: a
  CMR/važtaraštis (with the required amendments) and the PRK."
  - Route on the desk: Order · Draft · Pateikti · Email · **Print** · Done (bulk: Order · Gate pass ·
    **Print** · Done). A truck whose email went from the dashboard, or that something closed by
    itself, sits in "Needs you" with **Print documents**.
  - `orderStore.setState`: an automatic "done" (terminal's copy of the email, KIPIS "Atliktas", …)
    becomes the new state **`to_print`** for a truck PortSystem drove (it saved the PRK or sent the
    email) created from 2026-11-11 14:00 UTC (`PRINT_STEP_FROM`) and not yet printed. The
    operator's own "Mark done" still closes at once. Older trucks and trucks filed entirely by
    people close as before. `to_print` carries over to the next day like drafts do.
  - **Print documents** opens the print pack — the CMR, or without one the važtaraščiai from the
    order email with the release added where missing (`transportDocsFor`) — × Ro-Ro 5 / KKT 1,
    then the PRK × 1 / bulk 2 — and then marks the truck printed (`setPrinted`, `POST
    /order/printed`) → **Done**, without waiting for the terminal's copy. A pack with no CMR and
    no važtaraštis is opened but does **not** mark the truck: "make the CMR in its window, then
    print again". A važtaraštis takes the CMR's copy count (Ro-Ro 5, KKT 1) — confirmed by the
    owner 2026-11-11.
  - `emailCache.getEmailData(plate, date)` reads an earlier day's cache, so yesterday's trucks
    still find their važtaraštis. Route names are 9.5 px without letter-spacing to fit six steps.
  Checked: the rules on a throwaway data copy (8 cases: terminal copy → to_print, a second
  automatic close stays, printed → done, emailed + printed → done, older truck and hand-filed
  truck → done as before, Mark done → done, bulk with PRK printed → done); packs for LLE718
  (KKT: važtaraštis × 1) and MML743 (Ro-Ro: važtaraštis × 5 with "Release 273870"), both without
  PRK because their PRKs still wait for Pateikti; six route steps on one line at 1366 px, LT and EN.
- [x] **S31. Cancel a truck that is not a real order — built 2026-11-11 (owner's request).** An
  email read as a truck order by mistake (NDR243 — Agrokoncernas "didmaišiai 5 paletės į
  Micaičius", failed: no weight) had only "Mark done", which counts it as a finished truck. Every
  open truck now has **Cancel** next to Mark done (not while it is being filed); a confirmation
  explains it, and mentions a PortSystem PRK draft if there is one (it stays in KIPIS for the
  draft cleanup — KIPIS is not touched). `POST /order/cancel` → `cancelled`, history "cancelled
  by hand — not a real truck order". Not re-created: the Excel sync skips a plate with any record
  today (S24) and a repeat of the same email thread finds the closed record. No undo yet.
  Checked: refuses an already-closed truck and an unknown id. NDR243 left for the owner to cancel.
- [x] **S32. The desk matches KIPIS's open PRKs; a swapped truck replaces the old one — built
  2026-11-11 (owner's request).** Owner: the trucks left for today did not come — were they added
  for wrong reasons, and does the desk show as many trucks as KIPIS has PRKs? Found (read-only
  check): NGZ189//ZG485 was a stale duplicate — Linas Agro sent važtaraštis LAV00110184 for it,
  then an *updated* LAV00110184 for LTK202//TK202 (truck swapped) and PortSystem made a second
  truck; MTE728//NT605 had loaded on a colleague's PRK 261111-000640 (Atliktas) unnoticed. KIPIS
  had 10 open PRKs, the desk 4: our submitted-not-loaded PRKs (LLE718, HRK308) counted as done,
  and colleagues' PRKs for trucks PortSystem never saw (BO9077ET, JML150, LOZ024, AC0878IB).
  Owner's decisions → built:
  - NGZ189 cancelled, MTE728 marked done (their drafts left for the cleanup).
  - **Swapped truck** (`gmailRoute.replaceSwappedTrucks`): the same važtaraštis number (file name
    "LAV…PackSlip") from the same, **confirmed** sender naming another, newer truck cancels the
    older one; if its PRK is already submitted it only gets a history note for the operator.
  - **KIPIS sync** (`src/core/kipisSync.js`, `syncWithKipis` in server.js): reads the PRK list of
    the last 2 days (read-only) on the first shift tick after a start, then every 10 min 08–18, and
    on "Matching KIPIS → Check now" in the side panel. Road transport only (storage moves are not
    trucks). Our PRKs: status kept current, loaded → done. An open truck loaded on a person's PRK →
    done (no Print step; all its open orders, as repeated bulk emails left NND844/LID098/MOU324
    open twice). A person's open PRK for our truck without one → recorded. An open PRK for a truck
    PortSystem never had → a truck "from KIPIS" (drafted / submitted), closed when it loads,
    cancelled when annulled.
  - **Desk**: a done truck whose PRK is Pateiktas/Patvirtintas (number known) stays in Waiting as
    "Submitted — waiting for the truck to load" until KIPIS says loaded (today's and yesterday's).
  Checked: dry run on a copy of the day files with the real KIPIS list (stable: second pass 0
  changes); then live — 157 PRKs read, 32 corrections, desk 9 trucks = KIPIS's 9 open truck PRKs
  (KIPIS lists 11; NGZ189's and MTE728's unused drafts are not trucks). `/prk/recent` now also
  returns the list itself (read-only).
- [x] **S33. A cancelled važtaraštis cancels its truck — built 2026-11-12.** Linas Agro's system sent
  "Atšauktas (-i) krovinio gabenimo važtaraštis (-čiai)" for JCV034//OG708 (LAV00110374); the AI
  read it as "not a truck order" and the truck stayed ready to file (cancelled by hand at the
  owner's request). Owner asked whether AI should handle cancellations / plate changes and how
  the industry builds this; agreed plan: (1) fixed rules for machine-generated emails, (2) an
  evaluation set from stored emails, (3) then one-email-per-call extraction with a stronger model
  and an *intent* field (new order / cancel / change plate / change weight / not an order) with
  an evidence quote, acting automatically only when safe, else a card for the operator. No
  multi-model "pyramid" (low volume, fixed task). **Step 1 built:** `gmailRoute.cancelForWaybill`:
  a confirmed sender's "Atšauktas … važtaraštis" email is handled by a rule, not the AI — the
  document number (LAV…, attachment name and text) and the plates ("…valstybinis numeris: X",
  "…puspriekabės valstybinis numeris: Y") find the open truck from the same sender (today's and
  yesterday's), which is cancelled; with an already submitted PRK it only gets a note (Anuliuoti is
  a person's). Linas Agro's machine emails over 45 days: 72 new, 4 updated (covered by S32's swap
  rule / one truck per plate), 1 cancelled. Checked on the real JCV034 email against a copy of the
  day file: cancelled with the reason in its history, nothing else touched, a second run changes
  nothing. Steps 2 and 3 not started.
- [x] **S34. Our own release book; new Helm buyers — built 2026-11-12 (owner's request).** Balticfert
  (KPN387//NH791, MAP 11-52, "Release 293226") failed: "matches no buyer in the Helm/Yara release
  lists" — Helm's new release 293226 (Baltic Fert, UAB, 216 t) was in Helm's email of 2026-11-11
  19:28 but not yet in Helm's list on the stock server, and the Lots page could only offer buyers
  from that list. Helm also wrote: "From now all loadings for Lithuanian customers will be done via
  Helm AG". Built `src/core/releaseBook.js` + `config/releases.json` (written by the running system,
  not tracked, like lots.json):
  - Helm's release emails (subject exactly "Release <nr>", sender domain helmag.com — replies and
    clients' orders are not announcements) are read at intake into the book: customer, number,
    quantity, product, packing ("In 600 kg bb"; none = bulk), origin, from-date. Not truck orders.
    The four of the last 60 days were imported (256589, 273645, 291568, 293226).
  - `owners.fetchReleases` = the stock server's list (cached, still the authority for "left") +
    book releases it does not have. Book "left" = quantity − gross of PortSystem PRKs that recorded
    the release number (`loadsFrom.releaseNo`, new — `releaseBook.usedKg`, 90 days).
  - A book release has no vessel (the emails name none): `resolveOrder` takes the vessels of the
    seller's stock report holding the cargo with a truck's worth; set on the Lots page if needed.
  - Lots page **Releases** section: number, seller, buyer, product, vessel, left, source; book rows
    have a vessel picker and ✕; **Add a release** by hand. Buyers now include book buyers, so
    Balticfert matched "Baltic Fert, UAB" by itself.
  Checked: KPN387 resolves to Helm release 293226 on ADAROSE (216 t left). Still blocked by lot
  260723-001481-L (ADAROSE, MAP 11-52 CE Fertilizers) — owner Helm suggested, not confirmed — the
  owner confirms it on the Lots page.
- [x] **S35. Failed trucks: Try again + Cancel; Try again confirms a suggested lot owner; every
  truck opens its own email — fixed 2026-11-12 (owner's report).**
  - Balticfert's KPN387//NH791 kept failing after S34 — not the release any more (it resolved to
    293226 on ADAROSE) but lot 260723-001481-L (ADAROSE, MAP 11-52) with no confirmed owner; the
    fix was a detour to the Lots page that the truck row did not make clear. **Try again** on a
    truck stopped only by "owner not confirmed" now shows the lot(s) with PortSystem's suggested
    owner and asks "Confirm this owner and file the PRK?" — yes confirms (`/lots/confirm`) and files;
    no suggestion → "set it on the Lots page". Still a person's confirmation.
  - A failed truck shows only **Try again** and **Cancel** (owner: "too many buttons"); Fix order
    and Mark done are gone from that row — the plate opens the order for fixing.
  - "Not all emails are shown when pressing the plates": the window searched today's email store
    by plate only. 85 trucks of the two previous days had their email under their own day, and 5
    showed another email (the store is keyed by plate; a later email for the same truck replaces
    the entry — MPF877, NCB196, …). Now `/order-email?id=` finds the order's own email by its
    message id (`emailCache.findByMessageId`, its day ± 1), else reads that one message from the
    mailbox (`imapMail.fetchMessage`, read-only); a truck from KIPIS says it has no email. The
    print pack and the CMR draft use the same lookup (`orderEmail` in server.js). Checked: 101 of
    101 trucks of the last 3 days open their own email (12 from KIPIS say so), in 2.4 s.
- [x] **S36. An order withdrawn in a reply cancels its truck — built 2026-11-12 (owner's request).**
  Baltic Agro (Lapatinskas) sent HDM755//NJ615 ("TSP 46 po 600 kg", also to forwarder@bpa.lt), then
  six minutes later replied "Atsiprašau, laiškas ne jums"; the AI read the quoted original and
  counted it a duplicate — the truck stayed (failed: no Baltic Agro release for TSP 46). Cancelled
  by hand at the owner's request. Until the AI reads intent (S33 step 3), a fixed rule
  (`gmailRoute.isWithdrawal` / `cancelWithdrawn`): a reply (RE:/ATS:/AW:/SV:) from the same,
  confirmed sender, same thread (subject without prefixes), whose **own** text — cut at the
  sign-off, a disclaimer or the quoted email — says "laiškas ne jums", "ne jums skirta",
  "klaidingai išsiųsta", "atšaukiu/atšaukta", "nebereikia", "nebeatvyks", "not for you", "sent by
  mistake", "please ignore/disregard" or "cancel(led)", cancels that thread's open trucks (a
  submitted PRK only gets a note). Such a reply leaves the normal reading only if it actually
  withdrew a truck. Checked on the real reply against a copy of the day file (HDM755 cancelled,
  nothing else), and on 239 replies of 30 days: the first version matched 32 (disclaimers "per
  klaidą", uncut quotes) → tightened to 4, all real cancellations in wording, of which only the
  Lapatinskas one would act (the others: our own office's "Atšauktas" to the terminal, MSC's
  container "Atšaukite PTA" — other senders / no truck thread).
- [x] **S37. No trucks from KIPIS without an email; no Print for a truck a colleague finished —
  fixed 2026-11-12 (owner).** Owner: "we don't pull PRKs from KIPIS if we don't have a matching
  email" — reverses S32's "from KIPIS" trucks (which the owner had chosen on 2026-11-11 as "all
  open PRKs"). `kipisSync` no longer creates trucks; it still keeps our own PRK statuses, closes a
  truck of ours loaded on a colleague's PRK, records a colleague's PRK on our truck, and the desk
  still shows our submitted-not-loaded trucks as waiting to load. The 12 trucks it had made were
  cancelled (5 colleagues' PRKs of 2026-11-11, 4 more today, and 3 **duplicates of our own** 10 Nov
  drafts LTK202/MTE728/NGZ189 — the sync only looked at the last two days of orders, a second
  reason to drop it). Also: EZV710 and MOB412 had gone to `to_print` when the terminal's copy of a
  colleague's hand-sent email closed them while our own PRK was still a draft — `needsPrinting`
  now skips a truck whose own PRK is still Ruošiamas and whose email did not go from the
  dashboard; the two were set done, their drafts now under "Delete these" (S25). Checked: sync run
  after the restart, 0 changes, no truck from KIPIS; desk 6 trucks, all from emails.
  **Also removed (owner, same day):** S32's "Submitted — waiting for the truck to load" rows. They
  were done trucks (route at Done, no buttons) pulled back into Waiting while their PRK had not
  loaded — all three were colleagues' trucks with nothing to act on. Done stays done; the PRK
  status is in the Truck log and the truck window. The sync still keeps the statuses current.
- [x] **S38. Lithuanian case endings in cargo names — fixed 2026-11-12 (owner).** Owner: Agrokoncernas
  has a Helm release for Karbamidas (Urea) (273870, HEINZ — on the stock server's
  `stock_helm_sheet4`, which PortSystem already reads; `releasai.html` shows the same) — "we need
  to catch this automatically". It was caught for "Karbamidas (500) gran." (MML745 → 273870) but
  MML743//SN216's cargo was read as "karbamido" (genitive), which the name comparison did not
  match, so it fell through to Agrokoncernas' own cargo and failed ("no lot of karbamido").
  `owners.releaseMatches` now compares word stems with Lithuanian case endings dropped (words of
  6+ letters: -as, -o, -ą, -u, -ui, -ai, …). Checked: the expected pairs; all 73 real cargo names of
  30 days × every release product — exactly one match changed, the intended "karbamido" ↔
  "Karbamidas (Urea)". MML743's today's order (a reply to yesterday's, whose draft
  261111-004328 waits for Pateikti) left for the owner.
  **Bag size (same day, owner: "Karbamidas (UREA) is packed in 500 kg"):** with no size in the
  cargo name, `getBagKg` (PRK filler, dispatch email, CMR) and the truck window's `bagKgOf` took
  600 kg — "karbamido" / "Karbamidas" got 600 kg bags (wrong gross and bag count). Now a size in
  the name still wins; else urea (karbamid… / urea) = 500 kg; else 600. MML743's draft
  261111-004328 (2026-11-11, "Karbamidas") was filed with 600 kg bags (gross 18 531, 31 bags
  instead of 18 537, 37) — the owner checks/corrects it before Pateikti.
- [x] **S39. New loading instructions for bagged cargo — 2026-11-12 (owner).** Owner: for BigBag
  (non-BULK) cargo add "KRAUTI MAIŠUS TIK SU ŠVARIA BEI SVEIKA PAKUOTE, KRAUNASI v.n.t, BIG BAGAI!
  MAIŠUS REIKIA GERAI NUVALYTI! GRŪDOVEŽIUI akte nurodyti kiek maišų pakrauta aukštuose." Now the
  bagged text (`DEFAULT_INSTRUCTIONS` and the two BB rows of `Instructions/Instructions.xlsx`) is
  those three lines word for word, then the old "ISITIKINTIS, KAD PRIEKABOJE NERA…" line. BULK stays
  blank. Found on the way: the table has GMOP twice (Ferromar Bulk with no text, and BB), and the
  first match won, so a bagged GMOP truck got blank instructions. The row whose Cargo Type fits
  the truck now wins (then a row with no type). The xlsx was rewritten by the `xlsx` library
  (cell formatting is not kept); the backup is in the session scratchpad.
- [x] **S40. "Check by hand" list removed — 2026-11-12 (owner: "completely useless").** The box under
  Checking mail (and its warning toast and "I have checked them" button) listed emails that had
  plate-like numbers but were still not read as an order after the one-at-a-time re-read (A32).
  In 3 days it listed 6 emails, no missed order: UHB's "Dėl pakrautos produkcijos" loading
  confirmations (×3), Helm's "Re: TSP" reply and an Autovesta container reply. The re-read itself
  stays (it is what catches UHB-style tables). An email still not read is now only a warning in
  `server.log`. Removed: `data/mail_missed_<date>.json`, `/gmail/missed/clear`, `missed` in
  `/gmail/last`.
- [x] **S41. Our draft goes by itself when a colleague submits their own PRK — 2026-11-12 (owner).**
  Owner: "the cleaning up of drafts that were duplicated by user by hand should be automatic. If
  you see the same plates with status after Pateikti — delete our own draft and move the truck
  to the next stage." In the 10-minute KIPIS sync (`kipisSync.applyKipisList`): another PRK for
  the plates, created on or after the order's day, Pateiktas / Patvirtintas / Atliktas /
  Užbaigtas, and the truck's PRK is our own Ruošiamas draft. Then the order takes the
  colleague's PRK (`orderStore.supersedeDraft`; ours kept in `order.ourDraft`). An open truck
  goes to `submitted` (Email; Print for bulk), or done / to print if loaded. A done truck stays
  done. The same sync then runs `prkDelete.sweepFinished`, which now takes these drafts plus
  the S25 ones (done and emailed): no button needed. It runs only when there is something to
  delete. Each draft is re-checked as Ruošiamas on its own page before Šalinti and logged in
  `prk_deletions.jsonl`. A replaced draft never moves or cancels its truck, and its status goes
  on `ourDraft`, never on the colleague's PRK. The Pateikti watch and the amend skip replaced
  drafts. RULES.md Rule 7 amended. The "Delete these" button stays as a manual fallback.
  A done truck counts too (MML745 had been closed with no email from here, so the S25 rule missed
  it). Dry run on a copy of the order files: 14 checks passed. **Live, 2026-11-12 12:12:** the
  first sync matched KTU519, MML745, EZV710 and MOB412 to a colleague's PRK (Patvirtintas,
  Atliktas, Užbaigtas ×2). None of our four drafts was still in KIPIS: not in the full Ruošiamas
  list, and opening them read-only found nothing, so a person had already deleted them. The sweep
  now records such a draft as "not in KIPIS", or it would look for them every 10 minutes. That
  is safe because the full Ruošiamas list decides what is a draft. Nothing was deleted by
  PortSystem in that run.
- [x] **S42. The PRK prints as its own PDF — 2026-11-12 (owner).** Owner: "in the PRINT stage I
  need to be able to print not just the Vaztarastis, but the PRK as well in a separate PDF." The
  Print step now has two buttons in place of "Print documents": **Važtaraštis / CMR** (Ro-Ro × 5,
  KKT × 1) and **PRK** (× 1; bulk × 2). Each opens its own PDF (`/order/print-pack?part=transport`
  / `part=prk`; the PRK file is named "PRK <plate>.pdf"). An opened part shows ✓. The truck is
  done once every part it needs is opened (`orderStore.setPrinted` with `part`;
  `order.printedParts`): bagged, both; bulk, the PRK. The truck window keeps "Print pack" (both
  in one) and gains a "PRK" link. Checked: setPrinted by part on a copy (5 checks). Live on
  KTU519: the PRK came back alone (2 pages) and the važtaraštis alone (1 page); the truck was
  not changed.
- [x] **S43. One KIPIS check on the dashboard — 2026-11-12 (owner).** Owner: can "Spotting your
  Pateikti" and "Matching KIPIS" be one, "I don't want to confuse the user with too many buttons."
  Both read KIPIS's PRK list. The sync (`kipisSync.applyKipisList`) now also does the watch's two
  moves: our draft Pateiktas / Patvirtintas → `submitted` (Email; Print for bulk), and annulled →
  `cancelled`. It runs on the watch's triggers: about a minute after the operator's Pateikti
  (30 s quiet in the window), and every 5 min (was 10), 08–18. `runWatch` and the shift tick's
  watch step are gone. `prkWatch.js` is no longer called. `/prk/watch` answers with the sync.
  The dashboard has one row, **Following KIPIS**, with one Check now. Its line sums up per truck
  (submitted, loaded, annulled, on a colleague's PRK, our draft deleted); a failed deletion shows
  in red. Its list is a superset of the watch's: every Ruošiamas draft plus all PRKs submitted
  in the last 2 days. Dry run: 7 checks (and S41's 14) passed. Live: one run, 110 PRKs read, no
  change needed.
- [x] **S44. Bag count in the loading line, and Instrukcijos merged — 2026-11-12 (owner).** Owner:
  "v.n.t" is the number of BigBags; check whether the line is already written, combine it with what
  is there, remove doubles. S39 sent "v.n.t" literally and `.fill()` overwrote the field. Now
  (bagged only) the three owner lines come first with the PRK's own bag count (`bags` = net ÷ bag
  size, as on the Kroviniai tab), then every other line of the Instructions.xlsx text and of what
  KIPIS already showed in the field, each once (compared without case, diacritics or spacing; an
  old owner line with "v.n.t" or another count is replaced, wherever it sits in a line). BULK:
  no bag line, xlsx text and existing text merged the same way. No count (weight missing) →
  "v.n.t" stays, with a warning in the log. Checked offline (5 cases). Live: 261112-005875-PRK (MOO261//FD415,
  NPK, 40 bags) — field was empty in KIPIS; read-back and AI check passed on the full text.
- [x] **S45. BULK PRK: no Vietų skaičius; PRK printed once — 2026-11-12 (owner).** Owner: a bulk
  filing filled Vietų skaičius, "can't happen". The filler counted bags (weight ÷ 600) for every
  truck and typed them in. Now BULK has 0 bags: Vietų skaičius is not filled, and the read-back
  fails the draft if it is not empty; no bags are added to a computed gross; the AI check is told
  so. Two drafts were filed with it before the fix: 261112-005622-PRK (NCP833//UR866, 44) and
  261112-005712-PRK (MNY337//TT337, 45); they are cleared by hand before Pateikti. Live after the fix: NND844//ID598's 261112-007466-PRK
  (26 600 kg) — Vietų skaičius empty, gross as entered, read-back and AI check passed. Also: the PRK
  prints 1 copy for bulk too (was 2, one for the driver); a second is printed by hand when needed.
  `cmr.copiesOf`, the dashboard texts and their LT translations changed with it.
- [x] **S46. The PRK PDF is fetched once, for the email and the print — 2026-11-12 (owner).**
  Owner: pull the PRK for printing at the same time as for the email (bagged); bulk on the check
  that finds it Pateiktas or later. Before: bagged fetched it for the email and dropped it on Send,
  so Print fetched it again from KIPIS; bulk only on Print. Now `prepareDispatches` (shift tick,
  after the KIPIS check) also takes bulk trucks whose PRK is Pateiktas / Patvirtintas / Atliktas /
  Užbaigtas and not printed, and the PDF stays in memory until the PRK is printed (bagged: and
  the email sent), the truck is cancelled, or the order is older than yesterday. Kept in memory,
  not on disk (D10 stands); after a server restart Print fetches it from KIPIS as before.
  Live: MLL364//RZ814's PRK (a colleague's 261112-006321-PRK) was fetched the minute it was seen;
  bulk: NCS165//UY124's 261112-007076-PRK (made by a person, Patvirtintas) fetched in the same tick.
  - 2026-11-17 fix (owner: "pulling it every time, even for PRKs already pulled"): after every
    restart (12 on 2026-11-12 alone) the memory was empty, so the next tick fetched every unprinted
    PRK of today and yesterday again — bulk ones that were never printed through PortSystem stayed
    on that list for two days. The order now records `prkPdfFetched` (the number only, D10 stands)
    and the automatic fetch skips it; the email preview and Print still fetch on demand after a
    restart. A new PRK number on the order is fetched again.
- [x] **S47. One truck on two važtaraščiai is one order — 2026-11-12 (owner).** MOB272//PS118's
  email had Važtaraštis-46 (8 t) and -47 (16 t), both TRGAMSU600. The model returned one order per
  waybill, and the waybill-sum check (MLL371, 2026-11-10) only ran for exactly one order, so the
  order got 8 t and the draft 261112-006413-PRK was filed at 8 t / 13 bags. Now, in `checkMail`,
  bagged orders of one email with the same plates and cargo are merged first (weights added; the
  bag count follows from the weight), then the waybill-sum check confirms the total. Different
  cargo on one truck stays separate. MOB272's weight was set to 24 000 in the Excel and order; its
  8 t draft was deleted (owner's go-ahead) and refiled as 261112-006513-PRK: 24 000 kg net,
  24 040 gross, 40 bags; read-back and AI check passed.
- [x] **S49. The truck desk splits bagged and bulk — 2026-11-12 (owner).** Owner: the list is hard
  to read past 7–10 trucks; split bulk / non-bulk, keep an option to show all. A switch above the
  tabs: **Bagged · Bulk · All**, each with its truck count and a yellow badge with how many of that
  kind need you. The status tabs (Needs you, Done, …) count only the chosen kind; new-sender
  confirmations follow their `bulk` flag. The choice is remembered in the browser (`localStorage`
  `kind`, default All). A search always looks through both kinds. Front-end only (`index.html`,
  `ui.css`, `i18n.js` LT: Maišuose / Birūs). Checked on the live desk: Needs you 10 bagged + 6
  bulk = 16, All 41 + 8 = 49; no page errors.
- [x] **S49. Fewer KIPIS checks, shorter wait for a bulk PRK — 2026-11-12 (owner).** Owner:
  "what is he checking a million times before a bulk PRK?" and NUF146//MI890 waited "far too
  long" after its weight was entered. Three causes:
  1. *Flip-flop.* The terminal's copy of a bulk loading order is read again on every mail check,
     and `markConfirmedPlatesDone` set the truck back to gate_pass_ordered from any open state.
     NCS165//UY124 went to_print ↔ gate_pass_ordered six times in 8 min (the KIPIS check moved it
     on each time), and every flip started another full round. It could also have pulled a bulk
     truck whose weight was just entered out of the filing line. Now it only moves a truck forward
     from received / ready, with no loaded weight and no PRK.
  2. *Double reads.* Each round read KIPIS's PRK list (two searches) for the filing check and again
     seconds later for the sync. `readPrkList` now shares one read for 60 s; after Pateikti and
     on the dashboard's button it always reads fresh.
  3. *Operator wait.* Automatic jobs waited 3 min after any click in the KIPIS window, restarting
     on each click (NUF146 waited from 17:14). Now 60 s, and 30 s for a round the operator started
     from the dashboard (weight entered, order fixed, Check mail). NUF146 was filed right after the
     restart: 261112-007532-PRK, 26 000 kg, Vietų skaičius empty. Its Siuntėjas valstybė is
     "Marokas" — taken from the DAP lot, not filled by us (we fill Lietuva only when empty).
- [ ] **S50. Quick filing while someone waits — 2026-11-12 (owner: "minimize the actions taken
  when a user is waiting for a result… it needs to be QUICK").** Measured: NND844//ID598 took 30 s
  from weight entry to saved draft — 17 s before the form opened (the PRK-list read: two KIPIS
  list searches, plus the KIPIS home reload), 13 s for the form, AI check and Saugoti.
  Done: a round the operator started (weight entered, order fixed, Check mail) is `urgent` — it
  skips the PRK-list read, using one from the last 5 min if there is one; the filing's own lot
  check (Rule 6) still stops a second PRK. Every filing now logs `[timing]` per step (home,
  Kroviniai, lots searched, form open, main tab, cargo line, AI check, saved). **Next:** read the
  timings of the first filing on 2026-11-13 and cut what costs most — candidates: the KIPIS home
  reload before Sekimas, `networkidle` waits (~15 per filing), the AI check (an OpenAI call before
  Saugoti; for bulk the read-back already covers every field filled).
  First live timing (NCP997//TI227, bulk DAP, 2026-11-12): weight → saved 18.7 s (was ~30): home
  0.8, Kroviniai 3.1, lots 4.9, form 6.3, main tab 8.5, cargo line 9.3, **AI check 17.6 (8.3 s —
  the biggest step)**, saved 18.7.
- [x] **S51. Bulk prints the CMR too; the KIPIS window stays yours after filing — 2026-11-12
  (owner).** (1) NCP997//TI227 went to done on its PRK print with the CMR not printed: S42 made a
  bulk truck's CMR optional. `PRINT_PARTS` is now CMR/važtaraštis + PRK for every truck; NCP997
  was put back to to_print (PRK print kept). (2) "What is it doing after submitting NCP997?" — the
  KIPIS check (the dashboard's Check, reading the PRK list: 16 drafts, then 127 PRKs) saw the
  Pateikti, then S46 fetched the PRK PDF for printing. (3) "Why is it checking 500 lots before the
  PRK?" — 500 is the list's row limit, not lots; those were the two PRK-list searches. Before the
  PRK they are gone for rounds you start (S50); after it, the check that followed each such filing
  took the KIPIS window to the PRK list just as the operator went to press Pateikti — now skipped
  for those rounds (the shift tick runs it: every 5 min, and a minute after Pateikti).
- [x] **S52. No AI check on bulk PRKs — 2026-11-12 (owner's decision).** The AI check (an OpenAI
  call before Saugoti) took 8.3 s of NCP997's 18.7 s filing. Bulk forms carry no bag count and no
  loading text; the deterministic field read-back already checks every value the run types in
  (payer, Instrukcijos blank, countries filled, plate, gross, Vietų skaičius empty), so RULES.md
  Rule 3 still holds. Bagged PRKs keep the AI check. Logged as "AI check skipped (BULK)";
  `prk_filings.jsonl` records `aiCheck: "skipped (bulk)"`. Also means no bulk PRK form goes to
  OpenAI any more. Expected bulk filing: ~10 s. Not yet seen live.
- [x] **S53. A truck read without its cargo gets one — 2026-11-12 (owner).** Owner: UHB Agro's
  "Release 291568 DAP" trucks came in with the cargo blank, "not identified" (NUF146//MI890 from
  126468; NCP997//TI227 and LHI945//MM146 from 126477), and were set to DAP by hand. Re-run, the
  model reads DAP + BULK every time — an occasional miss. Now, after extraction, a truck with no
  cargo gets: the cargo of the other trucks in the same email when they all agree; else the email
  re-read on its own; else the one known cargo its subject / text names (`findCargoInText`, which
  since S48 knows a bare "DAP" → "DAP 18-46"). Each fill is logged ("Cargo: … was read without
  cargo"); none found → a warning to fix it in the truck window. Not yet seen live.
- [x] **S54. The release number names the cargo — 2026-11-12 (owner: "a release is always given
  to a specific cargo from a specific vessel").** Step 2 of S53, before the AI re-read: a 6–10
  digit number in the email (subject, text, attachments) that is a release's number in
  `owners.fetchReleases()` (the stock server's lists — Helm's Release, Yara's Invoice / Delivery /
  Contract — plus our release book) gives the release's product; a bulk release also sets bulk
  (kept by the bulk-evidence check). Two different products for the numbers found → skipped.
  Checked on today's emails: 126468 and 126477 ("Release 291568 DAP") → DAP 18-46 / ADAROSE /
  bulk; MOB272's 126482 names no release → nothing.
- [x] **S55. The unloading place is read and stored for the CMR — 2026-11-12 (owner).** Owner:
  the unloading place is in the email (UHB Agro: "Išsikrovimo vieta:" with the address on the next
  line; Baltic Agro: the farm's name and address under the cargo, no label; Linas Agro: a table
  column) or in the važtaraštis (Agrokoncernas: "Iškrovimo vieta: …", over two lines). It is needed
  to pre-fill the CMR. CMR roles (owner): sender = the seller (Helm / Yara), consignee = the buyer
  in the release / instructions, the farmer goes in the place of delivery only — `draftFor`
  already did sender and consignee that way. Now: the AI extraction returns `unloading` per truck
  (same emails, one more field — no new data sent out); `deliveryFromText` also reads
  "Išsikrovimo", a value on the next line and a second address line; intake stores it on the
  order (`orderStore.setUnloading`, only when empty); the CMR's place of delivery takes the
  order's place first, for every truck (was own cargo only), then the email / važtaraštis text,
  then what was saved for the release. Checked on 126477 (UHB), 126482 (Agrokoncernas), 126409
  (Linas Agro), 126434 (Baltic Agro): all four places read. Helm's sender is not saved yet —
  the first Helm CMR saved sets it.
- [x] **S56. A truck must be in its own email — 2026-11-12.** Found while testing S55: in a batch
  of 4, run twice, the model once marked Linas Agro's 126409 "not an order" and put its truck
  JCV034/OG708 (with Linas Agro's unloading place) under Baltic Agro's 126434, losing NHS949. Read
  alone, both were right. Now a truck whose plate is not in its email's subject / text /
  attachments is dropped from that email (logged), and an email left without trucks is read alone
  by the existing second look. Same test also showed the UHB "Release 291568 DAP" email coming
  back with the cargo blank in a batch, twice — S54's release lookup fills it.
- [x] **S56b. Each email is read on its own, not 10 per AI call — 2026-11-13 (owner's go-ahead).**
  Measured on 4 of 2026-11-12's emails: one batch 9.6 s, with the mix-ups above; 4 separate calls
  at once 5.8 s, all correct. Of 439 mail checks, 335 had no new email, 69 one, 21 two, 14 three to
  five — so per-email calls are not slower. `aiExtract.extractOrders` now makes one call per email,
  at most 5 at a time (`PARALLEL`), each retried once if the reply has no result. Checked twice
  through the new code on 126477 / 126482 / 126409 / 126434: 6.9–7.8 s; DAP + bulk on all four UHB
  trucks, every truck in its own email, all unloading places read. Still seen: MOB272 marked bulk
  (the bulk-evidence check sets it back — "(600)" is a bag size) and once NHS949 without its
  trailer (fix in the window, S57). S53/S54/S56 safety nets stay.
- [x] **S57. Plates can be corrected in the truck's window — 2026-11-13 (owner).** Owner: the email
  sometimes gives only the tractor, or the truck changes when we talk to the driver; "the plates we
  put in should also be the plates it uses to fill in KIPIS". The window has a Plates field
  (tractor / trailer). On Save, `POST /order/plate` → `orderStore.changePlate`: the order's plate
  (stored "ABC123//DEF456"; a letters-only part joins the digits after it, "DEF 456" → DEF456;
  Cyrillic allowed), its row in today's orders Excel (`ordersExcel.renamePlate` — the PRK filler
  reads the plates from it, KIPIS gets "ABC123/DEF456") and the email stored under the plate move
  to the new plates; a stopped truck goes back in line. The old plates are kept
  (`previousPlates`), so a re-sent order table with them is the same truck, not a new one.
  Refused once the truck has a PRK (KIPIS holds the old plates — change them there, or delete the
  draft and file again) and when another open truck already has the new plates. Checked offline
  (scratch store and Excel): rename, filler finds the new plates, old plate no longer matches.
  Not yet used live.
- [x] **S58. Following KIPIS reads the top 50, not 2 days — 2026-11-13 (owner).** Owner: no need to
  open a PRK to read its status, it is in the list; no need for so much filtering — the list as it
  opens shows the latest changes first (a PRK whose status changes jumps to the top), and a check
  every 5 minutes already knows the older ones; the 2-day filtering only for the cleanup. Was: every
  sync (and the filing check before it) did two filtered searches (Ruošiamas, then 2 days of
  submissions) and cleared the filters again, ~16 s; the finished-draft sweep opened each of our
  drafts that had left the Ruošiamas list to read its header. Now `exportPrkList.topPrks`: open
  Prašymai krovai and read its first 50 rows as shown — no filter, no Filtruoti, unless a filter was
  left set or the row limit is under 50. The sweep takes those drafts' status from that read (not in
  it: recorded "no longer Ruošiamas"); deletion itself still opens the draft from the Ruošiamas list
  and checks its header (Rule 7). The 2-day read now runs in the daily cleanup (`runCleanup`, before
  the sweep) and, as a safeguard, on the first read after a server start or a gap over 2 h (nothing
  seen for that long — changes may have slid past row 50). Live: first Check now after the restart
  2-day (77 read, 16 s); the next top 50 (50 read, 2 s), no change needed. Not verified by us: that
  the list is ordered by last change (owner's observation). The daily cleanup (with its 2-day
  read) stays in the morning, first chance after 06:00 (owner, 2026-11-13: "Keep morning").
- [x] **S59. Plate corrections from email chains, and the PRK draft amended in KIPIS — 2026-11-13
  (owner).** Owner: "we asked for the trailer plates and they gave it to us — the system needs to
  recognise email chains and apply corrections; when a PRK needs to be amended, just amend it.
  Open the PRK and correct the plates." Found first: NHS949 (2026-11-12) had no reply — Baltic
  Agro's own email wrote "NHS949 PO559 Oleksandr …" and the model read only NHS949 (a space between
  the plates). Built:
  1. *Trailer in the same email:* a truck read with one plate gets the next word after it in its
     email when that has a plate's shape (letters + digits, ≤5 digits; not a name, an ID like
     "LP-154744", a phone, or a word on the next line).
  2. *Email chain:* a later email from the same company (sender's domain) naming an open truck of
     today / yesterday with more plates or another trailer (`plateCorrectionFor`) gives that truck
     the new plates (`plateChange.applyPlateChange`: order, Excel row, email link) — no second
     truck. Fewer plates change nothing; done / cancelled trucks are left alone; more than one
     candidate → none. Not applicable (e.g. PRK already submitted) → the reason goes on the truck.
  3. *PRK amend in KIPIS:* when the truck has PortSystem's own Ruošiamas draft (window or email
     change), the order is marked `plateAmend` and `processPlateAmends` (right away, else on every
     shift tick) opens the draft from the Ruošiamas list, ticks the old transport row, removes it
     with the transport section's own Šalinti (confirm in `#transportas_jspf_remove`, its name
     asserted to be `…:prkr_info:transportas:…` — never the document's Šalinti), adds the new
     plates (Pridėti → Markė " " → Numeris → Saugoti), reads the table back (exactly the new
     plates), presses the document's Saugoti, and checks it is still the same Ruošiamas draft with
     the new plates. Any doubt → stops before the document Saugoti; the error shows on the truck.
     A submitted PRK, or one a person made, is never touched — the change is refused with "change
     the plates in KIPIS by hand" (Pateikti is human-only).
  The truck card shows "correcting PRK … in KIPIS…" while it waits and the error if it failed; the
  window's Save shows the result. Checked offline (scratch store / Excel): trailer rule on 6 texts;
  a reply adds a trailer; a window change on our draft marks it; a submitted PRK is refused.
  **First live correction, 2026-11-13 10:44 (owner, truck window):** MML745 → MML745//SN217 on
  draft 261113-001050-PRK — 11 s from Save to "plates corrected" (old row removed, MML745/SN217
  added, document saved, Ruošiamas). Checked afterwards by opening the draft read-only: one
  transport row MML745/SN217, Ruošiamas; Instrukcijos ("KRAUNASI 40 …"), payer, both countries
  and both "automatiškai" ticks unchanged. Order, Excel row and history agree; `plateAmend`
  cleared. Not yet seen live: a correction from an email reply.
- [x] **S60. No session data in the logs — 2026-11-13.** A KIPIS session-probe timeout on
  2026-11-12 wrote Playwright's "Call log" to `server.err`, request headers and session cookie
  included (SECURITY.md: never log a secret). Now `src/core/logScrub.js`, installed first thing in
  `server.js`, passes everything the console prints through `scrub()`: the value of any cookie /
  set-cookie / authorization header line, JSESSIONID / Keycloak / token values and Bearer strings
  become `<removed>`. The probe logs only the first line of its error (`shortMessage`). Tested on
  made-up values (7 checks). The old line in `server.err` was redacted; `server.log` held none.
  That cookie belonged to a session that has since ended — logging out of KIPIS once makes sure.
- [x] **S61. Answering a lot / release question files every truck that waited for it —
  2026-11-13.** All 12 stops of 2026-11-12 were "lot choice — owner not confirmed" (7) or "order
  source — no release / who it buys from" (5); two lots stopped two trucks each, and each truck
  needed its own Try again after the answer. Now `requeueLotStops` (`server.js`) runs when a lot's
  owner is confirmed (truck card or Lots page), a company's settings are saved, or a release is
  saved / gets its vessel: every `failed` truck of today whose last note is such a stop — no PRK,
  not failed after Saugoti — goes back to `ready` and a round starts (30 s operator wait). One
  still unanswered stops again with its reason. The truck card's Try again → confirm no longer
  runs RUN PRK itself; both pages say which trucks are being filed again. Also: a truck blocked
  in a manual RUN PRK now records its failure kind, so fixes re-queue it. The confirmation itself
  stays a person's click. Checked on a throwaway day file (5 cases + repeat call). Not yet seen
  live. **Open (owner's decision):** confirm an owner without a click when the weight match
  leaves one suggestion.
- [x] **S62. A corrected weight corrects the PRK draft in KIPIS — 2026-11-16 (owner: "after manual
  input of 24000 kg it didn't automatically amend the weight. It should").** Saving the truck
  window only changed the order and the Excel row; a draft already saved kept its weight. Now
  `POST /set-cargo` compares what the draft was saved with (`loadsFrom.grossKg`) with the order's
  weight worked out as filing does (`navigateToCargo.draftWeights`: bags = net / bag size, gross =
  the entered gross or net + 1 kg per bag; bulk = no bags). Different, and the PRK is PortSystem's
  own Ruošiamas draft → `orderStore.markWeightAmend` and `processWeightAmends` (at once; else on
  every shift tick, as for plates, S59): the draft is opened from the Ruošiamas list and
  `setDraftWeight` changes the Kroviniai row's Svoris bruto and Vietų skaičius and the bag count
  in the Instrukcijos loading line (other lines kept), reads them back, presses the document's
  Saugoti, checks it is the same Ruošiamas draft and reads both tabs again. Any doubt stops before
  Saugoti; the error shows on the truck. A submitted PRK or one a person made is refused with
  "change the weight in KIPIS by hand" (Rule 8). The truck card shows "correcting PRK … in
  KIPIS…"; Save shows the result. **Live 2026-11-16:** NUA522//ZG643 261116-001691-PRK and
  MUH662//GE619 261116-001780-PRK, each gross 601 kg / 1 bag → 24 040 kg / 40 bags, saved,
  Ruošiamas (read back by the run). Not changed by this: the cargo line's packaging (already
  "43, Krepšys"), a bulk ↔ bagged switch (delete the draft and file again).
- [x] **S63. A bag size is not the truck's weight — 2026-11-16 (owner: "it identified it as 1 bag,
  600 kg. Which is incorrect").** Scandagra's order table reads "NPK(S) 10-13-25 (9)+Mg+Bor (YARA,
  FI), 600 kg" / "24" / address; the model returned 600 kg for NUA522 and MUH662 despite the
  prompt, and both were filed as 1 bag, 601 kg. Now, after extraction (`gmailRoute`), a bagged
  truck read with ≤ 1 500 kg is a misread: with one truck in the email its weight is taken from
  the text without the model — a written weight (`extractWeight`), else a bare number of tonnes on
  its own line (`emailExtract.bareTonnesKg`, 1–45, only when every such line agrees); otherwise the
  weight is left empty, so the truck stops with "no weight" instead of being filed wrong. The
  prompt also names this layout. Checked on both emails (24 000 kg) and across the 727 cached
  emails (the bare-number rule speaks in 95, agreeing with the written weight where there is one).
  Not yet seen on a new email.
- [~] **S74. A hand-filed PRK gives the truck its weight — 2026-11-30 (owner: DBG222//TU222 "is
  already done by another user by hand. Did it grab the weights?").** It did not: the KIPIS sync
  found the colleague's 261130-001406-PRK (Patvirtintas) and closed the order (`recordExistingPrk`
  keeps only number + status); the order kept no weight and its HELM stock waiting entry had
  0 kg. Now, for a PRK a person filed (no "PRK draft saved" for it) once it is Pateiktas or later,
  its PDF is read (`src/core/prkFacts.js`: "Bendras krovinių svoris Bruto", consignment lot(s),
  vessel, customs document) — the PDF already fetched for printing, or fetched for this, also after
  a restart or for a truck already printed. `orderStore.setPrkFacts` keeps it on the order
  (`prkFacts`, once per PRK number): bulk → weight, gross and loaded kg when empty; bagged → only an
  empty gross; a different weight already there is noted, not changed. `helmStock.pendingFromPrk`
  gives the truck's waiting stock entry the weight (bulk) and narrows its blocks to the one whose
  customs document matches — within the product's own blocks, since one declaration covers every
  product of a ship (ADAROSE: 5 blocks on 26LTLU900036A764R3). Adding the line stays the operator's
  click: the release, customer and contract are not on the PRK. DBG222 done by hand with the new
  code: 23 840 kg, entry on ADAROSE DAP 18-46 (b6780). **Not live until the server restarts** (it
  was not restarted: KIPIS was logged in and a restart needs the MFA code). Not yet seen on a new
  hand-filed PRK.
- [x] **S75. The daily cleanup leaves a done truck done — 2026-11-30 (owner: "yes, fix it").**
  WPR8554V//KN460PF (2026-11-26-001): our draft 261126-001488-PRK stayed Ruošiamas, a person
  marked the order done on 27.11, and the daily cleanup on 30.11 deleted the draft (right, Rule 7)
  and then set the order done → cancelled, which took its HELM stock line (24 000 kg HEINZ urea)
  away. `deleteOurDraft` cancelled every order whose draft it deleted unless called as "finished".
  Now an order already `done` stays done; its draft still goes, with the "filed on another PRK"
  reason. WPR8554V itself is still cancelled: whether it was loaded is not on record (no dispatch
  email, CMR or other PRK) — the owner to say; back to done restores its stock line.
- [~] **S76. A truck moved to a later day was filed twice — 2026-11-30 (owner: "bau52524 IS DONE
  TWICE IN kipis").** BAU52524//BAURA27: Friday's draft 261127-004516-PRK (order 2026-11-27-015)
  was left on the Friday record when S64d's hand fix cancelled it for Monday — not handed on
  (`handedOnDraft` needs "taken to … PRK draft … goes with it"). Monday's order 2026-11-30-001 was
  filed at once (S64c) and `listedPrkFor` skipped 004516 as "another trip's" PRK → second draft
  261127-006674-PRK. Today a person submitted 004516 (Patvirtintas); the sync did not see it,
  because `workDays()` takes the *calendar* yesterday (Sunday), so Friday's orders drop out on a
  Monday. The dashboard kept showing 006674 waiting for Pateikti. **Fixed by hand (owner: "yes, do
  that"):** 2026-11-30-001 takes 004516 (Patvirtintas → submitted, on to Email); the Friday record
  is marked as having handed 004516 on; our 006674 deleted (Šalinti, `POST /prk/delete`, audited).
  WGM8627V//WOS0660A had the same pair; a colleague's 261130-005049-PRK closed it and the sync
  deleted our 006680; Friday's 261127-004518-PRK not checked (the Tuesday cleanup takes it if still
  Ruošiamas). **Code fixed (owner: "yes, fix both"):** (1) `handOnDraftOfSameEmail`
  (gmailRoute.js), run on every intake order: an order without a PRK whose same email + plate sits
  on another day's record (drafted, or cancelled for the move) with PortSystem's own Ruošiamas
  draft takes that draft (drafted, "PRK draft saved … carried from …") and the old record is closed
  "taken to <day> — its PRK draft … goes with it" (`handedOnDraft`), before auto-filing can run.
  Dry run with stubbed writes on WGM8627V: its Monday order would have taken 004518. (2)
  `orderStore.previousDays()`: every day from the calendar yesterday back to the last working day
  ([Sun, Sat, Fri] on a Monday); used by `workDays()`, `pendingReleaseKg`, the "From yesterday" tab
  (`splitYesterday`, its take-to-today route, the `carried` mark) and the plate-correction /
  later-day lookups. On a Monday Friday's open trucks now show under "From yesterday" and the KIPIS
  sync follows them again. Live since the 15:00 restart; not yet seen on a new moved truck.
- [~] **S72. One CMR over two releases — 2026-11-27 (owner: "when we have a release ending and a
  new one beginning like now with UHB Agro releases, we need to finish the first release and add
  the second one all in the same CMR. So put two weights and mark each by release number").
  Built; needs a server restart and the owner's look at the printed CMR.** GZA184//ID436 (UHB
  Agro DAP, ADAROSE) was printed as CMR AI261127-01 on 291568 alone, 27 280 kg, though 291568 had
  only 3 200 kg left. Now:
  - The CMR draft (`cmr.js` `splitFor`) checks what the order's release had left before this
    truck — Helm: our ledger (quantity − every line on it, this truck's given back), since the
    stock server's figure lags; others: the release list. Less than the truck, and another of the
    order's releases holds the rest → `weights` [{ release, kg }]: the first release's remainder,
    the rest on the other; a release already used up → the CMR goes on the other one. A warning
    in the CMR window says which. The release the order was filed on is now the default choice.
  - The CMR window has "6 + 11 Weight per release" (release and kg, one per line; empty = one
    release), shown when the order has more than one release. Print checks the lines add up to
    box 11.
  - The PDF, laid out as the office's Avilda CMR DJ2711-1 for the same truck (owner's scan,
    2026-11-27): per release its number on a row of its own, the goods line under it from the left
    edge with box 10 and that release's kg in box 11; a dashed line under the last one, then
    "VISO :" with the total in box 11. Box 5: "Release 291568 / 296792".
  - Saved from that CMR: DAP's goods line "DAP Trąšos (Diamonio fosfatas)" and code 31053000;
    UHB Agro's consignee "UAB UHB AGRO / Plento g. 92, / Širvintos LT-19126, Lietuva" for
    291568 and 296792. Box 3 there is "Marijampolė, Gamyklų g. 5" / "Lietuva"; ours still
    splits an email address into place / street (S55) — set by hand on AI261127-01 only.
  - HELM stock ledger: such a truck becomes one line per release with the one CMR number (the
    office's own practice — e.g. GOP664//ET2536, CMR A032006, 20 400 + 3 600 kg). On Done
    (`recordDone`), or when the CMR is printed after Done (`followCmr`; lines already in a sent
    CMR batch or edited by hand are left). Leaving Done removes all the truck's lines.
  - Also fixed: a bulk CMR remembered "Bulk (birios trąšos) - DAP" as the product name, so the
    next DAP CMR printed the prefix twice.
  - GZA184 corrected in place: register line AI261127-01 now carries the two weights (the old line
    is in `data/cmr_register_corrections.jsonl`); its ledger line is now 3 200 kg on 291568
    (0 left) + 24 080 kg on 296792.
  - The Print step's green "Važtaraštis / CMR" button on a truck with no CMR and no važtaraštis
    opens the CMR window (owner, 2026-11-27: "instead of an error it should pop up the CMR
    generation window"); printing there counts as that step (`/order/printed`, part transport).
    Also when the list's count was stale and the server answers "No CMR or važtaraštis".
  - Open: `releaseBook.usedKg` (what is left on a release known only from Helm's email) still
    counts a split truck's whole weight on the release it was filed on; the PRK stays on its one
    lot (both releases are the same ADAROSE lot here).
  - **2026-12-02 (owner: "it didn't catch the new release for UHB Agro … I did it manually for
    NLO546").** 296792 was nearly used up and Helm's new 297713 (1.12, in our release book) was
    never proposed. Three causes, fixed (needs a server restart):
    1. `releaseStamp.releasesFor` matched only the filed release line (seller|buyer|vessel|
       product); 297713 has no vessel in the book, so the CMR never saw it and `splitFor` found
       no release to go on to. A vessel-less book release of the same seller, buyer and product
       now belongs to the filed line, with its vessel.
    2. `owners.resolveOrder` recorded the merged line's first number as `releaseNo` — 291568,
       used up — on every UHB DAP truck. It now records the first release of the line with
       anything left (`startsOn`): 296792 today, 297713 once that is gone.
    3. The HELM ledger took `releaseNo`, so six trucks of 1–2.12 (CMRs on 296792) went onto
       291568 (now −266 520 kg). `helmStock.draftLine` now takes the release on the truck's CMR
       first; `followCmr` sets a one-release CMR's release on the line too.
    - Checked on NLO546//GY497 with 1 620 kg left on 296792: the draft is "Release 296792 /
      297713", 1 620 + 25 280 kg — what the owner typed by hand.
    - The six ledger lines of 1–2.12 on 291568 stay as they are (owner, 2026-12-02: "everything
      else that was done before is correct"). Only two CMRs were corrected by hand: NLO546's
      split and OAN897//OP577's box 5 (drafted on 296792, printed "Release 297713").
    - Box 5 as printed now names the CMR's release (`cmr.printedRelease`: a box 5 of one
      "Release N" wins over the draft's `releaseId`); the ledger takes it on Done and on
      `followCmr`. OAN897's line l7026 was set to 297713 that way.
    - Same day, NUF141//FC270 was still filed and its CMR drafted on 296792 (owner: "still
      putting the old one"): the stock server kept showing 28 t left on 296792 after NLO546
      finished it. Releases of one line are now used in order: once the HELM ledger has a truck
      on a later release, earlier ones are finished (`owners.lastUsedIndex`), both for the
      release recorded at filing (`startsOn`) and the CMR draft's default. Checked: filing →
      297713; CMR drafts for NUF141 and NBU691 → "Release 297713".
    - Open: 296792 is in neither our release book nor the
      ledger's release list, so what it had left came from the stock server, which lags
      (28 120 kg shown; 1 620 kg was true); a release we know only from the stock server cannot
      be split on time.
- [~] **S73. CMR box 3: country and the unloading place's phone — 2026-11-27 (owner: "we should
  add the country to it when we write it. And a phone number if one is present for the unloading
  place in the email. make sure the phone number is for unloading place and not just one from the
  sender's signature"). Built; needs a server restart.** `cmr.js` `deliveryDetails`:
  - Phone only from the delivery block: inside the address ("…, tel. +370…"), contact lines
    directly under it with no empty line between ("Kontaktas: Vilmantas Vinickas +37069881182",
    Autovesta), or the "Pristatymo_kontaktas" column of Agrochema's order table — never
    "Vadybininko_Tel", the "info" (driver) line or a signature. Swept over all cached emails:
    170 delivery places, 12 with a phone, all from those spots; Agrochema's signature
    +370 687 11 195 is never taken. Agrochema's table address is now read too (was not before);
    "Gavėjas / pristatymo vieta:" is now a delivery label.
  - Country: the one the address already names, else the company's receiver country (Lots
    page), else the one in the consignee's address, else Lietuva.
  - Layout as Avilda DJ2711-1: a two-part place ("Marijampolė, Gamyklų g. 5") stays on the Vieta
    row, the country on Šalis/Country, "Tel. +370…" on the third row. Name + street + town (S55,
    HBU731) still go over the three rows; the country (and the phone) then follow the town.
    Buyer + street (Rotogran): the country after the street.
- [~] **S71. PRK algorithm review — 2026-11-27 (owner: "check that everything is optimal", then
  "fix 1–4 now, log the rest").** Checked `navigateToCargo.js`, `kipisLoad.js`, `checkPrk.js`, the
  filing routes and `data/prk_filings.jsonl` (154 attempts 11-11 → 11-26: 126 saved, 11 existing,
  14 blocked, 3 failed). No step goes past Saugoti; the duplicate checks and the no-retry-after-save
  rule hold. **1–6 and 9 built 2026-11-27, live since the restart at 10:00** (KIPIS reopened on
  its saved session). RUN PRK on an unknown plate checked live: refused, KIPIS untouched. `prepareFiling` checked offline on 27.11's six orders: the
  bagged ones pass with their filed weights, the two bulk trucks still without a weight stop before
  KIPIS. Not yet seen on a live filing.
  - [x] **1. One filing path.** RUN PRK (`/run-prk`) skipped the missing-data gate, the KIPIS
    PRK-list check (`listedPrkFor`), the one transient retry and `markFailure`;
    `/queue/process-next` skipped the PRK-list check. Both go through the same path as auto-filing:
    `fileOrder` now does the PRK-list check itself (`prkListForFiling` — the buttons use a list
    from the last 5 min, as S50). RUN PRK on a plate with no open truck on the desk is refused
    (it used to file with nothing to record it on).
  - [x] **2. Pre-flight reads what the filing reads.** The gate (`missingForPrk`) reads the order
    record, the filing reads the Excel row: 2026-11-11 order 025 and 2026-11-16 order 021 passed the
    gate and failed inside KIPIS with `Field "Weight" not found in row`. `prepareFiling` (navigateToCargo.js,
    called by `kipisLoad` before KIPIS) checks the Excel row's cargo and weight and stops with
    "the orders Excel row has no weight". The row is read once per filing now (was twice — item 6).
  - [x] **3. Data-only checks before KIPIS; honest block message.** The 29 t cap and the
    release/owner lookup (`owners.resolveOrder`) ran after home → Sekimas → Kroviniai (~3 s, and
    the operator's window taken). Every block said "form left open in KIPIS for review" — for all
    14 logged blocks no form was open. Both checks are in `prepareFiling`; the filler returns
    `formOpen` and the message says "(no KIPIS form was opened)" unless a filled form failed its checks.
  - [x] **4. Docs match the rules.** `steps.md`: deletion "only after a human approved the list"
    (Rule 7.4 pre-approves the daily run); stale "plate-only matching" gap (PRK numbers are recorded
    since A4); "Derived values" missing the operator's gross, bulk and urea's 500 kg bag.
    `navigateToCargo.js`: the `DRY_RUN` comment said "auto-submit" (it saves).
  - [x] **5. AI check on bagged cargo — owner's decision: removed (2026-11-27).** 126/126 passed. It can only block on
    values the field read-back already checks exactly (`aboutOurs`), and its expected values come
    from the same code, so it cannot catch a calculation error — only add a false block. ~2 s and
    plate/cargo/weight + all of RULES.md to OpenAI per filing. Same reasoning as S52 (bulk). Done: bagged cargo now saves on the read-back
    alone, like bulk; no PRK data goes to OpenAI. `checkPrkCompletion` in `checkPrk.js` is unused
    (kept: `readBackIssues` lives there). The filing log's `aiCheck` reads "none (read-back only)".
  - [x] **6. Excel row read twice per filing** (fixed with 2) (`kipisLoad` and `navigateToCargo`). Trivial.
  - [ ] **7. Packaging costs ~4 s of ~16.5 s.** After Saugoti: open cargo line → its Saugoti →
    document Saugoti again → reopen to read back → Atgal. If KIPIS takes `43, Krepšys` before the
    first Saugoti, one save goes. Needs a live test, planned: with the server
    stopped (it holds the KIPIS browser), fill a bagged PRK up to the read-back, then on the Kroviniai
    tab click the lot link before Saugoti → set `43, Krepšys` → cargo line Saugoti → see whether KIPIS
    returns to the same unsaved form with every value kept. Safe either way: before Saugoti no draft
    exists. If it holds, move `setBagPackaging` before the first Saugoti and keep the reopen read-back.
    Needs the operator for the MFA login; outside the shift.
  - [x] **8. Unconfirmed lot blocks a confirmed one — owner's decision: keep blocking (2026-11-27).** `chooseLot` stops when
    any candidate lot's owner is unconfirmed, even when the buyer's confirmed lot holds the truck
    (7 of the 14 blocks). Risk of filing anyway: the unconfirmed lot may be the one already loading.
  - [x] **9. Loose plate locator.** `getByRole('textbox', { name: /numeris/i })` also fits
    "Originalaus dokumento numeris"; the read-back would catch a misfill. On a closer look Playwright's strict mode
    already throws if `numeris` ever matches two fields, so it cannot misfill silently. The real gap
    was `Pridėti` with `.first()` (strict mode off): now the transport section's own button
    (`[name*=":prkr_info:transportas:"]`, in the new-form map of 2026-05-26 and used live by
    `setTransportPlates`).
- [x] **S70. A second trip is not closed on the first trip's finished PRK — 2026-11-26 (owner:
  "we had MLL365 yesterday twice. the second one didnt register").** MLL365//RZ815 had two
  orders on 25.11: 004 (LP-155006, 09:37) and 025 (LP-155031, 16:06, another važtaraštis). Both
  registered. 004 was closed by the terminal's email, with no PRK number on it. The KIPIS check
  on 26.11 07:47 then closed 025 as "loaded on 261125-001360-PRK (Užbaigtas) — a PRK made by a
  person", but that was the first trip's PRK. Filing already had the rule (`listedPrkFor`,
  `doneBlind`, KTU519 on 24.11). The KIPIS check's "made by a person" branch did not.
  `kipisSync.belongsToDoneTrip` now applies the same rule there: a finished PRK goes to an open
  order of a plate only when the list has more unclaimed finished PRKs for that plate and day than
  trips already done without a PRK number. On the owner's word, 025 was reopened (done → ready)
  and filed from the server on 26.11: draft 261126-002084-PRK saved (Ruošiamas), both checks
  passed, and it waits for Pateikti.
  - **The vessel went missing on "To today" (owner, 2026-11-26: "why is the vessel name missing").**
    The operator took 025 to today with its draft (→ 2026-11-26-007, then Pateikti →
    Patvirtintas). `/gmail/yesterday/today` carried the PRK number but not `loadsFrom`, so today's
    record had no vessel, lot, owner or gross kg. The dispatch email, the terminal routing
    (`terminalFor` reads the vessel) and the weight checks read those. The PRK itself was correct:
    it was filed from 025, which had ULSAN / lot 260924-001330-L / Agrokoncernas / 24 040 kg, and
    both checks passed. Fix: the held entry carries `loadsFrom`, and intake sets it on today's
    record with the carried draft. 007's `loadsFrom` was copied from 025 by hand. The history note
    on a carried truck now says "taken from <id> to today by the operator" instead of "the email
    gives <day>".
- [x] **S69. Several važtaraščiai print in separate tabs — 2026-11-24 (owner: "for trucks with
  several Vaztarastis/CMR rather open them in two separate tabs rather than single file").**
  `/order/print-pack?part=transport&doc=N` sends one transport document (with its copies);
  `X-Pack-Docs` gives the count. `/pipeline` gives each truck that can reach printing its
  `transportDocs` (the CMR = 1, else the stored email's PDFs; no KIPIS, no mail server). With more
  than one, the dashboard's Važtaraštis / CMR button opens that many tabs during the click (so
  they are not blocked) and fills each with its document. A tab the browser still blocks is
  reported ("allow pop-ups for this page"). The truck counts as printed once they are opened, as
  before. The truck window's "Print pack" link still gives the single combined file. Checked:
  KTU519 (2 waybills) → doc 0 and doc 1 each their own PDF, doc 2 → 404. Not yet seen: the
  button in the browser.
- [x] **S64c. Tomorrow's trucks are real orders — 2026-11-24 (owner: "make the loads in Tomorrow
  be as interactable as for Today. No need to move it to today, normal workflow").** A truck
  whose email gives a later day (a date on its line, "rytoj", or a dateless follow-up about a
  later-day truck of the same company) is no longer held on a waiting list. It becomes an order of
  that day at once: its row in `data/<day>_orders.xlsx`, its record in `orders_state_<day>.json`
  (id starts with the day). On its day it simply is one of that day's trucks.
  - **Intake** (`gmailRoute`): `ensureOrder({ date })`, `appendOrderRow({ date })`;
    `laterDayFor` routes a dateless follow-up; `plateCorrectionFor` looks only at that day.
    Waybill cancels, withdrawals, swapped trucks and the unread-plate check cover later days
    (`orderStore.workDays()`). Old waiting-list entries still come in through `order.released`.
  - **Filing**: the auto-filer, File all, Process next and the A10 / lot-stop retries take later
    days' ready trucks after today's. `findRowByPlate` reads the order's own day's Excel. The
    card's File now / Try again send the order id (`/run-prk { id }`); never a second PRK.
  - **After filing**: the KIPIS sync, PDF fetch, dispatch prep, plate / weight corrections and
    restart recovery cover later days. A PRK only counts for a truck when made on or after its
    day, so today's finished PRKs never close tomorrow's truck. The terminal's copy closes a
    later-day truck only after our dispatch email for it went.
  - **Kept off today's books**: no done-list entry; not in `prkNumbersFiled` until its day, so no
    cleanup (not even "Run now") deletes its draft early; the 2-day cleanup counts from its day.
  - **Edits**: weight / cargo / plates / loaded weight write the order's own day's Excel. A new
    sender's later-day truck gets its confirmation card as usual. A CMR for it carries its load day.
  - **Dashboard**: `/pipeline` returns `later` (with `forDay`). The Tomorrow tab lists them as
    full cards, nearest day first, marked "for tomorrow, 25.11"; not counted in Needs you or the
    alert. Old waiting-list entries still show below with To today.
  Live: KTU519//FD377's waiting-list entry became 2026-11-25-001 (drafted, 261124-006341-PRK,
  carried from 2026-11-24-022); a KIPIS sync left it as it was; the Tomorrow tab shows it (checked
  in Chrome). Sandbox-tested on a copy of the data: a dated order lands in its day's files, the
  filer finds its row, the auto-filer sees it, follow-ups route to it. Not yet seen live: a new
  email for tomorrow coming in, and a later-day truck through email → print.
  - **Fix the same day (owner: "the KIPIS check doesnt catch the change in PRK status for
    tomorrow's PRK KTU519")**: after Pateikti the sync gave "Patvirtintas" to the cancelled
    2026-11-24-022, which still carries the number, not to 2026-11-25-001. The "draft went with
    it" test was anchored (`/^taken to …/`), but `setState` stores the note as "drafted →
    cancelled — taken to …", so it **never matched**. That also kept the handed-on draft on the
    cleanup's list under the old record (MEO429's 2026-11-23-017 too). Now one test,
    `orderStore.handedOnDraft`, unanchored, is used by `prkNumbersFiled`, `listedPrkFor` and the
    sync. The sync prefers the record that owns the number. Live: the next sync moved 25-001 to
    submitted (006341 Patvirtintas).
  - **RYTOJ in the dispatch email** (owner: "if its for tomrrow add RYTOJ in bold letters into
    the email"). `dispatchEmail.dayMarker` puts "RYTOJ" (tomorrow) or "KRAUNASI 27.11" (a day
    after that) as the first line of a later-day truck's email, bagged and bulk. `withSignature`
    sends that line in bold in the HTML part. It is part of the editable text, so the operator
    can remove it. Checked: KTU519's preview starts with RYTOJ; today's trucks have no marker.
- [x] **S81. Move to today; a later day's truck finds its email — 2026-12-04 (owner, NGH350//GM923
  listed for 07.12: "need an option to move it to today as he is coming early. Also the
  Vaztarastis wasn't saved").** The važtaraštis was saved — with the email, in the 04.12 email
  store. `findByMessageId` looked only in the order's day ±1 (07.12, 06.12, 08.12), so a truck
  whose email gives a later day (S64c) lost its važtaraštis and Print offered a CMR. Now it also
  looks in the last 14 days' stores. The truck window has **Move to today** for a truck on a later
  day's list (`/order/move-today` → `orderStore.moveToDay`: PRK, sent email and history go with
  it; Excel row copied to today's file; the PDF in memory follows). Checked: NGH350 moved to
  2026-12-04-021 (submitted, 261204-001276-PRK Patvirtintas, email sent), its print pack gives
  the važtaraštis × 1. The button itself is not yet pressed from the dashboard.
- [x] **S80. Done looks the truck up in KIPIS and ties its PRK and weight — 2026-12-03 (owner:
  "when I press DONE on plates that have no weight or PRK connected it needs to search for it in
  KIPIS and then tie them", OAN897//OP577 of 02.12).** `/order/mark-done` now runs `tieFromKipis`
  first: when the truck has no PRK, it reads KIPIS's PRK list (yesterday–today, read-only) and
  ties the one `listedPrkFor` gives (another trip's PRK is not taken); when it still has no weight
  and the PRK was filed by a person, it fetches the PRK's PDF and reads the gross weight
  (`readPrkFacts`). Then it closes the truck — after the tie, so the HELM ledger's Done line has
  the weight. KIPIS closed/logged out, busy past 60 s, nothing found: the truck is still closed and
  the toast and history say why. `/order/tie-kipis` does the same for a truck already closed (no
  button yet). Checked live: OAN897's second trip (release 297713) — KIPIS has only the first
  trip's 261202-006649-PRK, so nothing tied (correct; that truck's PRK is still to be found, a
  person looks); HDD880//LR932 and MEB617//CY296 (closed by the terminal's copy without a PRK) tied
  to 261203-000881 and 261202-000757, 24 040 kg each. The Done click now takes ~20 s (toast shows
  "Looking for … in KIPIS"). Not yet pressed from the dashboard.
- [x] **S79. An email moved in the mailbox is still found — 2026-12-03 (owner, BI297JL//BI674HX:
  "it is trying to create a CMR, but there is a vaztarastis for it").** The truck's email
  (Važtaraštis-1217.pdf) was stored as UID 127486, but the INBOX's messages of 01–02.12 had been
  moved out and back (UIDVALIDITY unchanged), so it was now UID 128354. The attachment fetch
  failed, `transportDocsFor` silently left it out, and the Print step opened the CMR window. 32 of
  the 45 orders of 02–03.12 pointed at a UID that was gone. Now `imapMail.currentUid`: a UID that
  finds nothing is looked up again by the stored email's sent time + subject (email store, last
  14 days) and remembered for the run; `findAttachmentBuffer` and `fetchMessage` use it (the
  order keeps its old id). Checked against the mailbox: the waybill PDF comes back, 45 of 45
  orders resolve. Open: who/what moves the messages (a mail client rule, an archive run) — not
  known; the intake's seen-list is by UID too, so watch for a moved message being read as new.
- [x] **S78. A cancelled duplicate hands its submitted PRK to the truck left — 2026-12-03 (owner:
  "BI297JL//BI674HX was doubled, I cancelled one, but now the other one doesn't see KIPIS
  status").** The truck was read twice (Agrokoncernas 01.12 and Jukagros' "RE:" 02.12): 2026-12-02-004
  had our draft 261201-001894, 2026-12-03-001 had 261203-001181. The operator cancelled 003-001 and
  pressed Pateikti on its PRK; the sync kept updating the cancelled record (it owned the number)
  and the truck left showed only its stale draft. Fixed by hand the same day (001181 moved to
  002-004, Submitted; 001894 deleted by the sweep). Now `orderStore.handPrkToTwin` does it: a
  record cancelled by hand whose PRK is Pateiktas/Patvirtintas/loaded hands it to the one open
  record of the same plate (work days), with moveToDay's "taken to … its PRK … goes with it" note
  (so `handedOnDraft`, the sync and the cleanup follow it). The twin's own Ruošiamas draft becomes
  `ourDraft` and is deleted by the sweep. Called on `/order/cancel` and in `applyKipisList` when
  the sync sees a cancelled record's PRK submitted (the incident's order: Pateikti came after
  the cancel). Skipped, left to a person: a Ruošiamas PRK (the cleanup handles it), more than one
  open twin, a twin filing or waiting for sender confirmation, a twin with a PRK of its own that is
  not our unsubmitted draft. Tested on scratch data (incident replay + 5 skip/give cases); not
  yet seen live.
- [x] **S77. A dated loading line puts a truck on its day — 2026-11-30 (owner: "MA3908 scheduled
  for tomorrow is not showing up").** Linas Agro's emails give the day on a line above the plates,
  with a time after it: "Numatomas transporto atvykimo laikas pakrovai: 2026-12-01 09:00". The
  date check read only the plate's own line and the lines below it, so MA3908//A396H (and MD5293,
  KV6565, OT351, UI45, MMC540) went on 30.11. `loadDay` now also takes a date from any line of the
  email's own text that has a loading word (`LOADING`), a trailing HH:MM allowed. It comes after the
  plate line and the subject, and before weekdays and "rytoj". **Owner's decision, made knowing
  the cost:** 3 of those 6 trucks (MD5293, KV6565, OT351) were actually loaded on 30.11, a day early.
  With this rule a truck like that waits on the Tomorrow tab with no PRK until someone presses
  **To today**. Checked on all cached emails: 30.11-dated Linas Agro mails stay on today and the
  six 01.12 ones go to 01.12. Server restarted 17:29. Not yet seen live: a new Linas Agro email for
  tomorrow landing on the Tomorrow tab.
  - **Moved by hand (owner: "Yes, move both")**: the two still open, UI45//A432D (2026-11-30-038)
    and MMC540//NG345 (-040), became 2026-12-01-001 / -002 with their Ruošiamas drafts
    261130-005935-PRK / 261130-007080-PRK, plus rows in `2026-12-01_orders.xlsx`. The 30.11
    records are cancelled "taken to 2026-12-01 … goes with it" (`handedOnDraft` true). `/pipeline`
    lists both under `later`. Nothing was done in KIPIS.
- [x] **S64b. "Rytoj" puts a truck on tomorrow — 2026-11-24 (owner: "KTU519/FD377 is not showing
  up in tomorrows").** KTU519//FD377 loaded in the morning (2026-11-24-004, closed by the
  terminal's email, so no PRK number on it). Agrokoncernas's 15:23 email "KRAUSIS RYTOJ" ordered it
  again for tomorrow, with no date, so it went on today's list. Then the A5 check took the
  morning's Užbaigtas 261124-000553-PRK as the new order's PRK and marked it done. Two fixes:
  1. `loadDay`: when the truck's line has no date, the word *rytoj / rytojaus / tomorrow / завтра*
     in the email's own text (subject + new part, quotes cut) gives tomorrow. "ne rytoj" /
     "not tomorrow" gives nothing.
  2. `server.js listedPrkFor`: while another order of that plate and day is done with no PRK
     number, the finished (Atliktas/Užbaigtas/Anuliuotas) PRKs in the list are taken to be that
     trip's, not the new order's.
  Record fixed by hand: 022 cancelled and put on the waiting list for 2026-11-25 with its email;
  000553 attached to 004. Checked: 5 loadDay cases. Not yet seen live: an email with "rytoj"
  coming in.
  Then the owner took it back to today ("now automatically marked as done. that wont do"), and
  two more blocks showed:
  3. The intake found its record of today (same email) still **cancelled** and left it closed.
     Now a truck off the waiting list reopens its cancelled record (ready / needs_human). A done
     record is another trip and is left alone.
  4. Its Excel row was written a **second time**, identical, so the filer stopped on "2 rows (a
     second trip?)". `ordersExcel.appendOrderRow` now skips a row with the same plate, received
     time and sender. `navigateToCargo.findRowByPlate` counts identical rows as one.
  Live: 022 reopened and filed, 261124-006218-PRK (Ruošiamas), waiting for Pateikti.
  5. Four minutes later the mail check read the **terminal's 08:15 email** (the morning trip's)
     again, matched it by plate to the open second trip and closed it. The KIPIS sync then
     deleted the fresh draft 006218 as "done, our draft to delete". `markConfirmedPlatesDone` now
     skips an email sent before the open order's own order email arrived (`email.received`).
     `listedPrkFor` never takes a deleted (Ištrintas) PRK from the list. 022 reopened and filed
     again: 261124-006341-PRK (Ruošiamas). A mail check after it left it drafted.
  6. Then the owner had it moved to tomorrow with that draft ("now move it into tomorrow tab").
     The "taken to today … PRK draft … goes with it" rules (`orderStore.prkNumbersFiled`,
     `server.js listedPrkFor`) now also read "taken to <date>". The held entry's `prk` is
     attached by tomorrow's intake as before; its note now reads "carried from <id>". 022 is
     cancelled ("taken to 2026-11-25 … goes with it") and waits on the Tomorrow tab with 006341.
     Done by hand: there is no Today → Tomorrow button yet. Not yet seen: tomorrow's intake taking
     it in.
- [~] **S64d. More ways a later day is written — 2026-11-27 (owner: "DBG222 is for Monday, not
  today").** Friday 27.11, three Monday trucks were put on Friday's list: DBG222//TU222 (UHB
  "Release 296792 DAP 2026-11-30": the date is in the subject and in the flattened loading table's
  "Loading date" cell, a line of its own two lines under the plates) and BAU52524//BAURA27,
  WGM8627V//WOS0660A (Agrokoncernas "Pirmadienį krausis:" above the plates). `loadDay` now also
  reads (1) a lone date within 4 lines after the plate line, before the next truck's plates;
  (2) one date ending the subject, when no line gives one; (3) a weekday (LT / EN) on a line with
  a loading word (kraus-, pakrau-, pakrov-, atvyk-, atvažiuo-, load, arriv) in the email's own
  part → its next date ("Monday" on a Monday → today); only with no date found. Today's date now
  counts as an answer, so an email naming today and a later day stays today. Old vs new over all
  426 stored emails (each at its arrival time): only these three change (the other 16 differences
  are the uncommitted "rytoj" rule of 24.11). After the 15:55 restart, today's three records were
  cancelled and their emails read again: they are now orders of 2026-11-30 (S64c —
  2026-11-30-001..003, in the Tomorrow tab, filed ahead of their day). Friday's drafts
  261127-004516/-004518-PRK (BAU52524, WGM8627V) stay in KIPIS until the Tuesday cleanup — those
  two trucks have two drafts until then; Monday's are the ones to use. Today's Excel still has
  their three rows (no row removal exists; harmless — the sync skips plates with a record). Not
  yet seen live: a new email of this kind sent to its day by itself.
- [x] **S64. A truck goes on the list of the day its email gives — 2026-11-16 (owner: "these are
  for today and are not on the list").** Baltic Fert's email of Friday 13.11 listed
  "MFJ895/LM849 … 11.16" and "LMT403/MM104 … 11.16": Monday trucks. They were filed as Friday
  trucks, Monday's 06:44 cleanup deleted both drafts as "2+ days old", and Monday's email changing
  LMT403 to OBF470 was read as "not a truck order" (log line only). Four changes:
  1. **Load day** (`gmailRoute.loadDay`, no model): a date ending the truck's own line —
     "11.16" (month.day, day.month tried too), "18.11.2026", "2026-11-18" — after today and at most
     10 days ahead puts the truck in `data/scheduled_trucks.json` instead of on today's list. On
     its day the first mail check takes it through the normal intake. An email naming a waiting
     truck again moves its day; a same-company truck for the same day sharing a plate replaces it
     (as S59). The dashboard's mail line lists waiting trucks, each with **To today**
     (`POST /gmail/held/today`) — to prepare a PRK the day before, or when the day was misread.
  2. **Cleanup counts working days** (`orderStore.workdaysAgo`, RULES.md Rule 7.3 updated): a
     Friday draft now stays until Tuesday.
  3. **Change emails are read**: the prompt's "corrections are not orders" rule excepts an email
     that changes the truck / plates / driver. And an email from a confirmed sender that is still
     not read as an order but names a plate we do not have shows on the dashboard's mail line
     until the plate is known or the day ends (kept in memory, lost on a restart).
  4. **Quoted history is not ordered again**: when a reply's own part names trucks, trucks found
     only in the email quoted under it are dropped (Friday's reply had re-created four trucks of
     11.12 and 11.13). What is sent to the model is unchanged.
  Checked: 11 date cases; both real emails read twice (Friday's → two trucks for 2026-11-16;
  Monday's → relevant, LMT403 + OBF470). Live 2026-11-16 13:44: Friday's two trucks seeded as
  waiting, released onto the list, Monday's email changed LMT403//MM104 → OBF470//MM104; both
  closed at once by the terminal's own emails (a colleague had filed them by hand) — so no draft
  of ours. Not yet seen: a truck held overnight by itself, the dashboard lines (owner to check),
  a Friday draft surviving a Monday cleanup.
  **Decided (owner, 2026-11-16): on its own day.** A truck dated tomorrow appears tomorrow; to
  prepare its PRK the afternoon before, the operator clicks **To today**.
  **Tomorrow tab (owner, 2026-11-18: "Baltic Fert emails for tomorrow were not caught at all").**
  They were caught (OL8618//R6226, AIT566//JL5764 waited for 11.18), but the only sign was one
  line under the mail status. The desk now has a **Tomorrow** tab: a card per waiting truck
  (company, driver, cargo, weight, subject, "For tomorrow, DD.MM") with **To today**;
  `GET /gmail/last` `waiting` carries those details. The mail line keeps a one-line count.
  Checked in the browser with a stubbed truck (tab count, card, To today toast). **Not yet seen
  with a real waiting truck — owner to check** the next time an order names a later day.
- [~] **S65. Review fixes from the logs — 2026-11-17 (owner asked for a code review, then "fix 1–5").**
  **TO TEST (owner, 2026-11-17):** 1 is checked live; 2–5 still need a live check — a damaged
  day file stops the job and is copied aside (2); a ready truck without a weight stops with the
  reason and files after Fix order (3); an older PRK's PDF is fetched, a failing one backs off (4);
  a KIPIS sync timeout recovers from the home page (5). Tick each here when seen.
  1. **One KIPIS job at a time, for real.** Every job checked `isRunning`, then awaited the
     session probe (up to 20 s), then set it — so the mail timer's round and the shift tick could
     both pass and drive the window together. Now each job takes the lock in one step
     (`claimKipis()` in `server.js`) right before KIPIS; the loser gets "Another KIPIS job is
     running" and touches nothing. **Checked live:** two syncs fired at once → one ran, one busy.
  2. **No silent loss of a day file.** `orderStore.load` returned an empty day when the JSON could
     not be read, and the next save overwrote it; writes were not atomic, and the server restarts
     in a loop. New `src/core/jsonFile.js`: writes go to a temp file and replace in one step; an
     unreadable order / settings file (orders, `owners.json`, `lots.json`, confirmed senders,
     sender companies, `releases.json`) is copied aside (`*.unreadable-<time>`) and the error
     stops the job instead of starting empty. Caches (seen mail, email cache, done list) still
     count an unreadable file as empty but are written atomically. Tested offline.
  3. **A truck with missing data never reaches KIPIS.** Ready orders without plates, cargo, or
     (bagged) a weight now stop before any KIPIS step: `failed` with "the order has no weight (bags
     or kg); fill it in and it files by itself (KIPIS not touched)" — the Fix order edit requeues it
     (S4). Was: NDR243 (11-11, 11-16) ran a filing that could only fail on "Field Weight not
     found". In the stored history no truck without a weight was ever saved, so nothing that
     worked is stopped. Not yet seen live.
  4. **PRK PDF fetch.** `prkPdf.fetchPrkPdf` searched only PRKs submitted yesterday–today; an
     older PRK (261110-008268, 43 failures, one a minute) was never found. The search now starts at
     the day in the PRK number. `prepareDispatches` handles each truck alone (one failure no longer
     stops the others) and backs off: 5, 10, 20 min, then after 4 tries leaves it to Print / Send
     email. Not yet seen live.
  5. **Stuck page → PRK list from the home page.** 27 KIPIS syncs in a row timed out on
     `waitForLoadState('networkidle')` — one stuck page, every 5 minutes, because the list is
     reached from whatever page the window is on. `navigateToPrkList` now, on a timeout, goes to
     the KIPIS home page and tries once more (filing always started there). The other ~40
     `networkidle` waits are unchanged: shortening them blind could read a page before it loads.
     Not yet seen live.
  Still open from the same review: SMTP adds an error listener per command (the
  MaxListenersExceeded warning), `server.err` has no timestamps and is never rotated, bounces /
  auto-replies / our own domain land in "possibly missed", filing still reads the Excel row (S14).
- [x] **S66. One važtaraštis counts once; no truck over 29 t; earlier days' trucks editable —
  2026-11-20 (owner).** EZV710//DJ700 (Agrokoncernas, email 126878 of 19.11) had
  Važtaraštis-89.pdf attached three times, byte for byte (JVKBP-1592, 25 200 kg). The waybill sum
  (S47) added all three: 75 600 kg, filed as 261119-007676-PRK with 75 726 gross / 126 bags and
  "KRAUNASI 126". The operator submitted it (Patvirtintas) and sent the dispatch email ("126 big
  bags"); a colleague replied "42 bags, not 126" and the terminal asked to clarify the quantity.
  Owner: "more than 29k should be immediately marked as false if it's a single truck … the
  važtaraštis is the same 3 times. We need to avoid such mistakes." Now:
  1. an attachment whose text equals one already read is not read again (logged), and the sum
     counts each važtaraštis once, by its number ("VAŽTARAŠTIS JVKBP-1592"), else its text;
  2. `MAX_TRUCK_KG` = 29 000 (`emailExtract.js`): a sum above it is not used (logged), and the PRK
     filler refuses a weight above it before any KIPIS step — the truck stops with "weight … is
     more than one truck carries … correct the weight in the truck's window" (a data stop, so the
     corrected weight files it again);
  3. the truck window's Save works for a truck of an earlier day (it updated only today's Excel,
     so EZV710 could not be corrected — "not found"); its own record is updated.
  EZV710's weight is now 25 200 in PortSystem. **Its PRK 261119-007676-PRK (Patvirtintas, 75 726 kg,
  126 bags) is wrong in KIPIS and must be corrected by a person; the terminal is waiting for the
  right quantity (42 bags, 25 200 kg net).** Checked offline on the real waybill: the same PDF ×3 →
  25 200; two different (8 t + 16 t) → 24 000; one forwarded twice + another → 24 000; two
  different 25 t → 50 400, refused. Also asked: "To today" is offered only for yesterday's trucks
  without a PRK — a truck with a PRK stays on the desk as yesterday's until done.
- [x] **S68. The PRK PDF is fetched the moment the sync sees it submitted — 2026-11-23 (owner:
  "when trying to write the email from another PC it couldn't pull the PRK … he should pull and
  save the PRK the moment he finds the change automatically").** A Pateikti pressed on another PC
  is not seen in this PC's KIPIS window, so only the KIPIS sync finds it. Before: the sync marked
  the truck submitted, but the PDF came only on a later shift tick (`prepareDispatches`, which
  waits for a quiet KIPIS window), and never after the dashboard's sync button (GRJ153, MML743 on
  23.11 had none until Send email fetched them). The Email preview then gave "Another KIPIS job is
  running" at once whenever KIPIS was busy, and its failures were not logged. After a restart a
  bagged truck still waiting for Send had lost its PDF and was not fetched again (the
  `prkPdfFetched` mark). Now: `syncWithKipis` fetches the PDFs of the PRKs it has just seen leave
  Ruošiamas in the same KIPIS turn (`fetchPdfs`, up to 5); the preview waits up to 90 s for a
  running KIPIS job (`claimKipisWaiting`) and logs what failed; the mark no longer stops a bagged
  truck waiting for Send from being fetched again. The exact error on the other PC was not logged,
  so its cause is inferred. Not yet seen live.
- [x] **S67. The terminal's replies are not truck orders — 2026-11-20 (owner: "the trucks from
  yesterday need to be checked against PRK today to see if they were done already by hand").**
  Checked: yesterday's 3 leftover trucks (JUT146//PS119, JMR442//HF039, JMU739//HF631, needs_human,
  no PRK) were not trucks: KKT dispatch's "RE: … Pakrauta" replies of 19.11 17:14–17:44, read as new
  orders minutes after the real trucks' PRKs (261119-005542, -006767, -004809) went Užbaigtas. KIPIS's
  2-day list had no other PRK for them. The same happened 9 times on 17–20.11 (LZA544, MUK045,
  MLL371, KER553, KBV836, HZB686, EZV710, MMV331, MLL365 — today's 6 duplicates went to done when
  terminal@bpa.lt's copy came in). Now mail from @terminalas.lt is never read as an order (skipped
  as "a reply to a dispatch email"). The 3 of 19.11 were cancelled as not real trucks; the "From
  yesterday" tab is empty. Today's 6 duplicates were cancelled too (owner: "Yes, cancel them"),
  each checked to have its real truck of 19.11 with a PRK; leaving Done removed their double
  lines from the HELM stock ledger. MUK045 of 17.11 (done) was left as it was. Checking yesterday's open trucks against KIPIS's PRKs was already in the
  KIPIS sync (today's and yesterday's trucks, a PRK created on the truck's day or later; a
  person's loaded PRK → done) — it did not close these because their PRKs belong to the real trucks.
  Not yet seen live on new terminal mail.
- [x] **S48. "DAP is almost never caught as cargo" — 2026-11-12 (owner).** Checked: the UHB
  "Release 291568 DAP" email (126477) extracts DAP + BULK for all 4 trucks, alone and in its real
  batch (126466–126470, twice); every DAP order's Excel row says DAP/BULK (the 2026-11-12 ones
  were also saved from the truck window). Found and fixed: the cargo list (`config/cargo.xlsx`)
  did not know a bare "DAP" — "DAP 18-46"'s short words were skipped — so no vessel hint.
  `findCargoInText` pass 4: a 3-letter product word that starts exactly one entry (DAP, MAP,
  TSP) names it. Answered by the owner: the cargo came in blank — fixed in S53.
- [ ] **S17. A hand-filed PRK that is submitted but not loaded closes the order.**
  `recordExistingPrk` sets `done` for every status except Ruošiamas, so a Pateiktas /
  Patvirtintas PRK made by a person never shows "Send the dispatch email" (LNV103//OO974,
  2026-11-11). Option: set `submitted` instead, so the email step stays visible.
- [ ] **S18. Orders that arrive while the server is down are filed by people, then show as
  ready.** Worked correctly on 2026-11-11 (6 trucks, all found in KIPIS and not duplicated), but
  the dashboard said "ready" for them until the first round ran.
- [x] **S19. The server window was closed by accident** (2026-11-11, about 10:26 — the operator
  closed the minimised "PortSystem server" window; nine minutes without mail checks). From the
  next logon the Startup entry starts PortSystem with no window at all. To stop it on purpose:
  `stop-portsystem.cmd`. Not yet seen through a real logoff/logon.

### To do — the rest of the target workflow (after A1–A14)
- [ ] **A15. Specific missing-info prompts** (step 2). Every block reason becomes an action the
  user can take, e.g. "MLL365//RZ815: no weight in the email" with a field to fill that sends
  the order back to `ready`. Most reasons already exist as error messages in
  `navigateToCargo.js` / the gate; they need to reach the user, not just the log.
- [ ] **A16. Driver check-in event** (step 3b). A "Driver checked in" action per order, taking
  the plates the driver gives — entered by the operator during the call today, by a phone agent
  later. Built as an event so the phone agent plugs in without changes. Matching the caller to
  an order must work on the truck (tractor) plate alone, since the trailer part is the one that
  usually changes. Marks arrival and hands any plate difference to A20.
- [ ] **A17. Notifications in the web UI** (steps 5, 8, failures; D5). One notification path used
  by every step, shown in the browser: a notifications panel/list plus browser notifications
  while the page is open. No desktop-app install. Starts in PortSystem's own dashboard; moves to
  the platform front door when that exists.
- [x] **A18. Detect Pateikti — DONE 2026-11-10 (live).** `KIPIS_skills/PRK/prkWatch.js` reads the
  PRK list filtered by *Pateikimo data* yesterday–today (31 documents today; drafts have no
  submission date so they are not in it) and moves our drafted orders by status: Pateiktas /
  Patvirtintas → new state **`submitted`** (dashboard group "Submitted — send the dispatch
  email"), Atliktas / Užbaigtas → `done`, Anuliuotas → `cancelled`; the status cell's first line
  only ("Anuliuotas\nKLAIDA"). Runs after each RECHECK and on the 15-minute shift timer (after
  auto-filing), and from the dashboard's *Check submitted*. Live: MLL371, MIA722, LDC323 →
  submitted (Patvirtintas); 11 drafts unchanged. Also: the list's status and date filters stay
  set in KIPIS between reads, so every read now sets both (a "read all" after a Ruošiamas read
  would have silently returned only Ruošiamas). **Operator guard:** automatic jobs (auto-filing,
  this check, the daily cleanup) skip their turn when the operator clicked or typed in the KIPIS
  window in the last 3 minutes (`safePage.operatorActiveWithin`; the system's own clicks don't
  count) — they would pull the page away from a draft being checked.
- [~] **A19. Dispatch email — REWORKED 2026-11-10 to send from the dashboard (D11).** The Drafts
  version below worked but was invisible to the office (POP3). Now: a submitted truck has an
  **Email** button → preview (`GET /dispatch/preview`: routing-table recipients RoRo/KKT + Cc,
  subject, text, PRK PDF fetched into memory and viewable at `/dispatch/pdf`; warns if the truck
  was already emailed today) → the operator may edit subject/text or switch terminal → **Send**
  (`POST /dispatch/send`, `src/core/smtpSend.js`: SMTP over TLS 465 to mail.bpa.lt, same account
  and pinned cert as IMAP, minimal client — no new dependency) → recorded on the order
  (`dispatchSent`, never twice), logged to `data/dispatch_sent.jsonl`, PDF dropped from memory;
  the Cc copy closes the order on the next RECHECK. SMTP login verified; first real send not yet
  done. The automatic Drafts step is removed. *Earlier (Drafts) version, kept for the record:*
  For every `submitted` order without one, in the
  automatic round after the Pateikti check and on *Check submitted*:
  1. **Already sent?** The office Cc's `terminal@bpa.lt`, so a hand-sent dispatch email is in the
     inbox (from terminal@bpa.lt, to a dispatch address, naming the tractor plate) → no draft,
     order marked "email sent". (Sent folder is empty — the copies live in the inbox.)
  2. **PDF:** the PRK opened from the list (submission date yesterday–today), *Spausdinti*, the
     download caught in memory (`browser.captureDownload`, `KIPIS_skills/PRK/prkPdf.js`) — the
     downloads folder handler is bypassed, Playwright's temp file deleted at once.
  3. **Email** (`src/core/dispatchEmail.js`, format from the office's own emails): subject
     "VESSEL CARGO PLATES"; body: cargo – N big bags, "Atgabenta: laivas VESSEL", plates,
     driver (from that day's orders Excel); PDF attached. Recipients from the routing table
     (`src/core/terminals.js`): **KKT** for ULSAN ammonium sulphate and NPK 14-14-21 (operator)
     → ktdispecerine@, vidas@, gates@, lina.armonaitiene@terminalas.lt; **RoRo** otherwise →
     dispecerine@terminalas.lt; Cc terminal@bpa.lt. Hand-built MIME (no new dependency).
  4. **Appended to `INBOX.Drafts`** (`\Draft \Seen`) — the one mailbox write allowed; never sent.
     Recorded on the order (`dispatchDraft`), so never twice; dashboard: "email draft ready
     (RoRo/KKT)" / "email sent". The terminal's Cc copy, once the operator sends it, closes the
     order on the next RECHECK.
  Live: NDL364 and GRJ153 recognised as already emailed; a `[TEST PortSystem — delete me]` draft
  for LDC323 read back correct (To/Cc, subject, body, 49.7 KB PDF). Also: the in-page guard now
  blocks *Anuliuoti* as well as Pateikti while automation drives (it sits next to Spausdinti).
- [ ] **A20. Amend plates at check-in** (step 3b; D4). Compare the driver's plates with the PRK;
  if they differ, update both the `Originalaus dokumento numeris` field and the transport row,
  then `Saugoti`, and run the A2/A3 checks again. Map the amend screens first (`kipis-fill`,
  record in `steps.md`). Drafts only (D6): check the status is `Ruošiamas` before editing;
  submitted PRK → human task via A15/A17.

### Later (not needed for packaged-cargo autonomy)
- [ ] Bulk orders: `gate_pass_ordered` + weight entered → back into the queue (Remaining gap #5).
- [ ] Payer, terminal and 600 kg bag weight out of code into rules (Phase 5).
- [ ] End-of-day `Šalinti` sweep execution (needs A4). Required now that D4 = pre-make — unused
  drafts pile up otherwise. Candidate to move up once A1–A20 are under way.
- [ ] Phone agent for driver check-in calls (Phase 8) — only once A1–A19 run reliably.

- [~] **"From yesterday" tab — 2026-11-20 (owner), REPLACES the morning close below.** The
  morning close was wrong: on 20.11 at 06:00 it shut 7 real trucks of 19.11 (KBV836, HZB686,
  KER553, MLL365, MMV331 — their PRKs Patvirtintas later that morning; MPF877, which called at
  ~09:15 and had a colleague's PRK 261120-001104; EZV710, draft), and they left the desk. All 7
  reopened (Patvirtintas → submitted, the draft → drafted). Now nothing is closed:
  `staleTrucks.splitYesterday()` keeps on today's desk a truck of yesterday with a PRK or to
  print whose email / gate pass names today (as before); every other open truck of yesterday is
  sent apart (`/pipeline` → `yesterday`) and shown in the dashboard's **From yesterday** tab, not
  counted in Needs you or the alerts, but with its buttons working (dispatch email, print, Mark
  done, Cancel — by order id). A truck there without a PRK gets **To today**
  (`POST /gmail/yesterday/today`): it goes on the held list for today with its stored email and
  the mail check runs, so it is filed through today's intake (today's Excel, order, auto-filing;
  an unconfirmed sender is asked again); yesterday's record is cancelled. Tested: the split on
  19.11's trucks (NSZ966 stays on the desk, its email names 20.11; the 7 reopened + 4 unconfirmed
  go to the tab); MPF877's dispatch preview opens. Not yet seen: the tab in the browser and a
  To today run (needs the restart).
  - [~] **To today with a PRK draft — 2026-11-24 (owner, MEO429//ZN345: "move it to today before
    completing it, so that it logs correctly").** A truck of yesterday whose PRK is still
    Ruošiamas (state drafted) now also gets **To today**. The held entry carries the PRK
    (`prk: {number, status}`); today's intake makes today's Excel row and order, attaches that same
    draft, sets it drafted ("PRK draft saved … taken to today from <id>") and marks the plate done —
    no second PRK. Yesterday's record is cancelled ("… its PRK draft N goes with it") and is skipped
    by `prkNumbersFiled` (watcher and 2-day cleanup follow today's order) and by `listedPrkFor`'s
    other-trips set. A submitted PRK is still refused. Syntax-checked, server restarted; not yet
    run: MEO429's To today in the browser.
  - [~] **To today automatically — 2026-12-02 (owner: "if we have an email sent today for an order
    from yesterday it should automatically be moved to today").** `autoFromYesterday()`
    (`gmailRoute.js`) does the To today move inside the mail check: an email **sent today**, with no
    later day of its own, from a **confirmed** sender of the same company (domain) names a plate of
    exactly one open truck of yesterday, and nothing open today shares a plate. Yesterday's record
    is cancelled ("taken to today … is about it"); the new email's order becomes today's, with
    cargo / weight / driver / unloading taken from yesterday where the email leaves them out, and a
    Ruošiamas draft carried (only when the plates are the same — the draft holds them). Left
    alone: a submitted PRK, a KIPIS-made truck, an unconfirmed sender (the button stays for those),
    two or more matches, the same email reprocessed. If today's save fails, yesterday's record is
    reopened as it was. Tested with a stubbed store (10 cases, scratch script); not yet seen on a
    real email after a restart.
  - [~] **To today keeps an ordered gate pass — 2026-12-02 (owner, KTB031//TO224).** A bulk truck of
    01.12 at `gate_pass_ordered` (dispatch email sent 14:25) went to the From yesterday tab (no PRK,
    so not carried), where its weight cannot be entered (`/order/loaded-weight` writes today's
    Excel only); To today then made today's record at `ready` without the gate pass, so no weight
    step either. Now both To today and the automatic move carry `gatePass` (`gatePassOf()`):
    today's record gets yesterday's `dispatchSent` (`orderStore.carryDispatchSent`, so the email is
    not sent again) and goes to `gate_pass_ordered` → Enter the loaded weight. KTB031's record of
    today (2026-12-02-012) was repaired by hand the same way. Open: a gate-pass truck could stay on
    today's desk instead of From yesterday (`staleTrucks.isCarried`) — not changed.
  - [~] **Move to tomorrow from the dispatch email — 2026-12-02 (owner: MML748//SN218 and
    MML743//SN216 moved to tomorrow after Pateikti).** The dispatch email dialog has a "Move to
    tomorrow" tick (shown for a truck of today or earlier, before its email is sent). Ticking puts
    `RYTOJ` + a blank line at the top of the text (unticking removes it; bolded when sent). After
    Send, `/dispatch/send` (`tomorrow: true`) calls `moveToTomorrow`: the Excel row is copied to
    tomorrow's file (driver for the CMR), then `orderStore.moveToDay` copies the record (PRK,
    `dispatchSent`, loadsFrom, history) to tomorrow under a new id and cancels today's with "taken
    to <day> (<id>) — its PRK <n> goes with it". `handedOnDraft` now also matches "its PRK <n>", so
    the KIPIS sync, `listedPrkFor` and the cleanup follow the PRK to tomorrow's record. The cached
    PRK PDF moves too. Tomorrow's record closes on the terminal's copy like other later-day trucks
    (`laterSent`). A failed move after a sent email shows as a toast, not "Not sent". Store logic
    tested on a scratch data folder (10 checks); dialog checked in Chrome without sending. Not yet
    seen end-to-end on a real Send.
- [~] **Morning close of yesterday's leftovers — BUILT 2026-11-17, WITHDRAWN 2026-11-20 (see above).** Nobody always tells
  us a truck was cancelled or never came, so yesterday's unfinished trucks (NCD129, LBR683,
  LID098 on 17.11) stayed on the desk. Now, once each morning from 06:00 local,
  `src/core/staleTrucks.js` closes yesterday's carried trucks (PRK draft / waiting for its email,
  or to print) as done, with the reason in their history — **unless** the truck was ordered for a
  later day (its order email, or the newest email stored under its plate, names today or a later
  date) or its gate pass was (the dispatch subject sent names one, e.g. "… (palaidas) - 11.17").
  Only PortSystem's record changes; KIPIS is not touched — an unused draft still goes with the
  2-day cleanup, and a Patvirtintas PRK of a truck that never came is the operator's to annul.
  Runs once per morning, so a truck that reaches "to print" later in the day stays. Dry run on
  17.11's three: NCD129 and LBR683 close, LID098 stays (gate pass "- 11.17"). Not yet seen live.
- [~] **PortSystem's day is the local date — FIXED 2026-11-17 (owner).** `todayString()`
  (`src/core/dateManager.js`) returned the UTC date, so the day (order store, seen-email list,
  email store, orders Excel, done list) changed at 02:00 local (03:00 in summer), while the mail
  search starts at local midnight. An email from 00:00–02:00 was filed under yesterday, then read
  again as new when the day changed: MII815//NG923 (email 01:09) was filed as 16-025 at 01:10 and
  again as 17-002 at 02:00. Now the local date, like `orderStore.daysAgo` already was. Held
  trucks (S64) now come in at midnight, not 02:00. Boundary tested (23:59, 00:01, 01:10, 02:00,
  summer). Not yet seen live over a night.
- [~] **Email time in the order dialog — 2026-11-17 (owner).** Pressing a plate now shows when
  its email arrived, next to the sender (`from · YYYY-MM-DD HH:MM`). The email store
  (`data/email_cache_<date>.json`) now keeps the email's date; emails stored before this show the
  order's own "received" time (`DD.MM HH:MM`) instead. Owner to check on the dashboard.
- [x] **Cleanup "Delete all now" — 2026-11-10.** A run that deleted nothing read like a failure:
  the result now says how many drafts are ours but under 2 days old and how many are other
  people's (never touched), and a busy/not-run press says so. Operator: the dashboard button
  now deletes **all** of PortSystem's unsubmitted drafts, today's included (confirmation says
  so); the automatic daily run keeps the 2-day rule. RULES.md Rule 7 updated.
- [~] **A32. Emails the batch skips are read again alone — BUILT 2026-11-10.** UHB's three
  "Release 291568 DAP" emails (loading table with JSB303/IA973 and NEZ584/ZB927, bulk DAP from
  ADAROSE) were judged "not a truck order" each time they were in a batch of 10, so neither
  truck was logged (the office emailed the terminal by hand); read alone, both trucks come out
  every time. Now an email the batch drops whose text has plate-like numbers is extracted again
  on its own; still nothing → the log and the Check mail message name it ("has plates but was
  not read as an order"). The summary no longer files these under "ignored (Not Check)": it
  counts "not truck orders" and "from Not-Check senders" separately. Tested on the 15:41 email.
  The two trucks themselves were not recreated (already handled by hand).
- [~] **A31. MML743//SN216: wrongly bulk, gross weight ignored, cargo renamed — FIXED 2026-11-10.**
  (1) The AI extraction (10 emails per call) marked it bulk although its email and waybill say
  "Amonio sulfatas (600) gran."; run alone it says bagged every time — the flag bled over from a
  neighbouring bulk email. Now bulk stays only on evidence in the truck's own email (BULK /
  palaidas / birios, or MOP cargo); a bag size in the cargo name is never bulk; corrections are
  logged. (2) The PRK computed gross itself and ignored the operator's figure: a gross weight
  entered on the dashboard now goes into the PRK as written (empty = weight + 1 kg per bag), and
  the AI check accepts it. The dashboard's suggested gross used 600 kg bags for everything — it
  now reads the bag size from the cargo name and is only a hint. (3) Saving the order editor
  replaced the cargo with the cargo list's name ("Amonio sulfatas (600) gran." → "Gran AS"),
  losing the bag size — the cargo is now kept as typed.
- [~] **A30. Bulk loading-order email — BUILT 2026-11-10 (preview tested; first send not yet).**
  Bulk is ordered by email first; the PRK follows once the terminal reports the loaded weight.
  A bulk truck not yet ordered is under *Needs you* with **Order loading** → the same preview and
  Send as A19, in the format of Dalius's 15:41 email: subject "PLATES - CARGO (palaidas)"; body
  plates + driver, company, "Laivas VESSEL", "(ORDERED / LT NAME) - palaidas", and the three
  loading lines (40 t gross, report the exact weight for the PRK, clean cargo); no attachment.
  Vessel from the order's release or seller (`owners.resolveOrder`); terminal by the same rule;
  recipients from `BULK_DISPATCH_RECIPIENTS` — KKT bulk goes to vidas@, ktdispecerine@, vbs@,
  gates@ (vbs@ instead of lina.armonaitiene@ used for bagged), Ro-Ro to dispecerine@. Sending
  sets the order to `gate_pass_ordered` ("Loading ordered — waiting for the loaded weight").
  Preview for LID098//ID448 matched Dalius's email and warned it was already sent.
- [~] **A29. What Pateikti needs on the PRK — BUILT 2026-11-10 (live on one draft).** Operator:
  Pateikti is refused without (1) the sender's country — *Siuntėjas → Valstybė* = Lietuva, filled
  when empty, like the receiver's; (2) for bagged cargo, the cargo line's *Pakuotės rūšis* =
  "43, Krepšys": after the draft is saved, the lot link opens the cargo line, the packaging is
  set, its Saugoti only stores it in the document, so the PRK is saved again and the cargo line
  reopened to read it back (steps.md 30–33). A packaging failure keeps the draft and shows "set it
  by hand". `POST /prk/amend` brings drafts filed earlier up to date (sender country + packaging);
  live on MOB153's 261110-003789-PRK, read back from KIPIS.
- [~] **UI redesign — BUILT 2026-11-10 (operator: too much on one page, unclear next step,
  dated/cramped, hard to find a truck).** "Truck desk": one list of trucks, each with a route
  line (Order · Draft · Pateikti · Email · Done; bulk: Order · Gate pass · Done) marking where it
  stands and **one button for its next step** (Send email, Try again, Fix order, File now). Tabs
  with counts — **Needs you** (default) · System working · Waiting · Done · All; search by plate,
  company, cargo, PRK (`/` focuses it). Sender confirmations sit at the top of *Needs you*. The
  automation (auto-filing, Pateikti check, draft cleanup, manual filing, Lots & owners) moved to
  a side column; action results show as a toast. Light "harbour fog" look; status colours from
  the maritime signal flags (yellow needs you, blue system, red failed, green done); Barlow
  Condensed / Public Sans / IBM Plex Mono. Shared styles in `public/ui.css`; Lots & owners uses
  them too. `/pipeline` now also returns each order's vessel and last note. Waiting for the
  operator's verdict; then the BPA Platform (VesselCalc) in the same look.

### Decisions (the operator's call — record the answer here)
- **D1. Mail intake stays manual (RECHECK) for now** — decided 2026-11-09. Only filing is
  automated (A12). Revisit later.
  **Reversed 2026-11-10:** the operator asked for as little interaction as possible; the server
  now checks mail by itself (A12). Set `MAIL_CHECK_MINUTES=0` in `.env` to go back to manual.
- **D2. AI check unavailable + deterministic check passes → save** — decided 2026-11-09. A
  wrong `Ruošiamas` draft can be deleted afterwards, so saving is the accepted risk.
- **D3. Keep-alive by clicking between pages is allowed** — decided 2026-11-09 (A9).
- **D4. Pre-make the PRK at `ready`; check-in confirms the plates** — decided 2026-11-09.
  Operators used to wait for the call because the actual plates often differ from the order
  (usually the trailer part). KIPIS lets plates be amended, even on a submitted PRK, so
  pre-making is fine: at check-in the real plates are compared and the PRK amended if they
  differ (A20). Unused drafts still need the `Šalinti` sweep.
- **D5. Everything is used through a browser, no local install** — decided 2026-11-09. The goal
  is a browser-based CRM; notifications live in that web UI (A17). The worker itself (Playwright,
  KIPIS with MFA, stock API, mail) still runs on the office PC — only the people move to the
  browser. Cross-project direction recorded in `C:\BPA\CLAUDE.md`.
- **D6. Automation amends plates on `Ruošiamas` drafts only** — decided 2026-11-09. A submitted
  (`Pateiktas`) PRK with wrong plates is never edited by the machine: it becomes a human task
  ("<plate>: PRK already submitted, driver arrived with <new plates> — amend by hand").
  Written into `KIPIS_skills/RULES.md` as Rule 8.
- **D7. Dispatch email drafts go straight into the `terminal@bpa.lt` Drafts folder over IMAP**
  — decided 2026-11-09, replacing the earlier Outlook COM decision. The draft is visible in any
  mail client or webmail (fits D5), and the operator presses Send there. The only write allowed
  is appending a new message to Drafts — no sending, no changes to other mail; intake stays
  read-only (`EXAMINE`). Recorded in `SECURITY.md` §5.
- **D8. The operator may press Pateikti in the automation's browser window** — decided
  2026-11-10. The in-page Pateikti guard now arms only while automation drives the page
  (`withAutomation`, `safePage.js`); the machine still never presses it (RULES.md Rule 1).
  *Direction (not in force):* move step by step to automatic submission, with the human check
  moving to the dispatch email — the email is the gate that lets the terminal load a truck.
  Needs an explicit change to Rule 1 by the operator before any automation targets Pateikti.
- **D11. The dispatch email is sent from the dashboard** — decided 2026-11-10, replacing D7's
  IMAP Drafts (every office PC reads terminal@bpa.lt over POP3, which never shows server-side
  Drafts; the office uses Outlook). The operator opens the preview (Email button on a submitted
  truck), checks recipients, text and the PRK PDF, may edit the text or switch RoRo/KKT, and
  presses Send; PortSystem sends it over SMTP. Fits D5 (browser) and D8 (the email is the human
  gate). SECURITY.md §5 updated.
- **D10. No PRK PDF copies kept on the PC** — decided 2026-11-10. The PRK lives in KIPIS and in
  the dispatch email; A19 fetches the PDF only to attach it to the email draft and keeps no file
  (A19a "save the PDF" is folded into A19b).
- **D9. Transwina buys from Helm** — 2026-11-10. Companies with no release line of their own get
  a "Buys from" seller on the Lots & owners page (`config/owners.json`).
- **D12. Lot owners stay confirmed by a person** — owner, 2026-11-17. The weight-based owner
  suggestion is never accepted by itself, even with one candidate.
- **D13. D11 stands: the dispatch email is sent by a person** — owner, 2026-11-17: "human needs
  to review the email, not just the PRK". No automatic Send after Pateikti.
- **Baltic Agro TSP (HDM755//NJ615, 2026-11-12)** — owner, 2026-11-17: the email was sent to us
  by accident; Baltic Agro has no Helm release for TSP. Not a gap to set up (the order was already
  cancelled by hand).
- **D14. PortSystem owns the HELM AG stock report** — owner, 2026-11-18: the hand-kept
  "HELM AG STOCK REPORT BULK+BB.xlsx" moves into PortSystem; it must still produce the same-format
  Excel. Each Done truck adds its line. See "HELM AG stock ledger" below.
- *Open (HELM stock, asked 2026-11-18, defaults applied until answered):* where the Consignment
  number comes from (default: our CMR number if we issued one, else blank to fill on the page);
  Tipas (Tentas / Grūdovežis — default: the plate's last known type, else blank); whether the Yara
  GBL report and the EMPTY BB / PLOMBOS sheets come in too (default: HELM STOCK only); what an
  un-Done truck does (default: its line is removed).

---

## Current state (verified against the code — last updated 2026-07-31)

Working: IMAP polling directly against the real mailbox, sender Check/Not-Check classification, **AI-based email extraction**
(plates/cargo/weight/bulk/relevance — regex extractor still present, paused behind
`AI_EXTRACT=false`), **confirmed-sender gate** (unconfirmed senders' orders held at
`needs_human`, never auto-filed), daily Excel, 3-tier vessel resolution (stock API →
`cargo.xlsx` → `Instructions.xlsx`), **order state store** (`orderStore.js` — per-order
lifecycle, handles the same plate ordered twice in a day), full PRK fill-and-save flow with an
**AI completion check** before `Saugoti`, a **Pateikti guard** (structural, blocks the submit
click regardless of code path), a one-at-a-time **queue worker** for non-bulk orders, a
**read-only KIPIS PRK-list reader** with a Rule 7 deletion-eligibility gate (export/delete UI
not built yet), and a two-column dashboard (plates/pipeline on the left, KIPIS controls on the
right) reachable from other machines on the office LAN.

**Built since the 07-20 snapshot:**
- **PDF and Excel attachment parsing** (`fetchAttachmentText`, originally in `gmail.js`, now
  `imapMail.js` — see the IMAP migration bullet below) — waybills, CMRs and
  HELM AG-style loading-list `.xlsx` attachments are parsed and fed to the AI extractor
  alongside the email body. This is often the *only* source for cargo grade, BULK status and
  quantity — the order email itself frequently just says "MOP" or "DAP" with a bare plate.
  (The PDF path existed as dead code for a while — it called `pdf-parse` with the v1 API against
  a v2 dependency and threw on every call; nobody noticed because nothing exercised it. Fixed,
  and extended to spreadsheets.)
- **Bulk gate-pass tracking.** New order state `gate_pass_ordered`, sitting between `ready` and
  `done`: when terminal@bpa.lt emails a BULK truck's gate-pass request to KKT dispatch
  (`dispecerine@terminalas.lt` / `ktdispecerine@terminalas.lt`), the order moves here instead of
  straight to `done` — the real weight is still pending. A non-bulk truck's terminal
  confirmation still goes straight to `done`. This is effectively the "awaiting weight" state
  Phase 4 called for, built without needing outbound send (see the note under Phase 4).
  **Important architectural correction to the two-workflows section above: terminal initiates
  its own gate-pass email to KKT dispatch — PortSystem observes it inbound, it does not need to
  send the "order loading" email itself.** That send was assumed to block this on the Gmail
  `send` scope; it does not.
- **MOP-potash bulk exception.** MOP/gMOP/sMOP cargo is always bulk at this terminal even when
  the source email never says the word BULK — a documented exception to the literal-word-only
  rule (see `CLAUDE.md`'s BULK detection section), because the grade (g vs s) and BULK status
  routinely aren't known until terminal's confirmation or a loading-list attachment reveals them.
- **Quote-chain phantom-order fix.** Reply-thread emails (Transwina etc.) re-quote the entire
  prior conversation below each new line; the extractor was re-reading old, already-ordered
  plates out of that quoted history as if they were new orders every time the thread grew. Now
  strips everything from the first quote marker before extraction. A same-day backfill of
  cargo/weight from attachments (`updateOrderCargo`, gap-fill only, never overwrites) also
  exists for orders that were saved before an attachment was parsed correctly.
- **Manual escape hatches:** a **Done** button on every Pipeline row (marks an order done
  directly, bypassing PRK filing — no undo yet), and a cargo/weight/gross-weight/BULK edit modal
  reachable by clicking any row (writes to both Excel and the order store immediately). Gross
  weight auto-fills as `net + net/600` for a bagged order and is disabled for BULK (no bag count
  applies).
- **Company attribution per order**, derived from the sender's email domain, with a fallback to
  the display name for free-mail senders (Transwina dispatch from a personal Gmail account) and
  a manual-override path (`config/sender_companies.json`, `POST /sender-company`) for whatever
  neither heuristic can resolve.
- **Dashboard rebuilt.** The old Truck List (a second, parallel queue view built on
  `doneTracker` directly) was removed as a duplicate of Pipeline; its cargo/weight/BULK editing
  moved into Pipeline's own row-click modal. **The Tasks panel and page-scanner tooling were
  removed** (see below) — the roadmap language further down that still describes them as
  shipped/available is now aspirational again, not current.
- **Legacy Microsoft Graph/Outlook email-ingestion pipeline removed** (`src/run.js` and
  everything under `ingestion/`, `processing/`, `excel/`, `extractors/`) — predated the Gmail
  integration, was never wired into `server.js`, but `npm start`/`npm run dev` still pointed at
  it. Fixed to point at `src/server.js`. The project now also has a git repository (there wasn't
  one before), with `credentials/`, `session/`, `data/`, `.env` gitignored per `SECURITY.md`.
- **Automatic background mail polling (server-side `setInterval`, `GMAIL_POLL_INTERVAL_MS`)
  was added then reverted the same day.** Mail is fetched only on a manual RECHECK click again
  (`GET /gmail/emails`, `gmailRoute.js`) — no timer runs `pollAndProcessEmails` on its own. The
  dashboard's own soft-refresh timer (`public/index.html`) still re-fetches the
  Pipeline/Confirmations panels every 2 min, but that only re-renders already-stored state; it
  does not touch the mailbox.
- **Migrated intake from Gmail API to direct IMAP** (`src/core/imapMail.js`, replacing
  `src/core/gmail.js`). Root cause of the "sometimes lags by 10-20 minutes" complaint:
  `bpaterminal1@gmail.com` was never the real inbox — it was a POP3 import mirror of
  `terminal@bpa.lt`@`mail.bpa.lt`, and Gmail's own POP3 fetch schedule (observed 2-15 min lag in
  `X-Gmail-Fetch-Info` headers) was outside our control no matter how fast we polled Gmail's API.
  Connecting straight to `mail.bpa.lt` via `imapflow` removes that hop. Read-only `EXAMINE` (not
  `SELECT`) so the shared human-used mailbox's unread state is never touched; a per-day
  `data/seen_<date>.json` tracks which UIDs were already processed, replacing Gmail's history-ID
  cursor. Attachment fetch/parse (PDF via `pdf-parse`, `.xlsx`/`.xls` via `xlsx`) carried over
  unchanged, now sourced from raw MIME via `mailparser` instead of the Gmail API's part tree.
  No OAuth: `IMAP_HOST`/`IMAP_PORT`/`IMAP_USER`/`IMAP_PASSWORD` in `.env`, so the UI's mail-status
  badge dropped its "Reconnect" button entirely — there's no auth flow to reconnect, just
  credentials that either work or don't. `src/core/gmail.js` and the OAuth credential files under
  `credentials/` are retired but not yet deleted (kept until the new path is confirmed stable in
  production). **Live-tested 2026-07-31**: 26 emails processed through the new path in one poll,
  0 errors, dedup and terminal-confirmation matching both correct (see CLAUDE.md's "Mail
  credentials" section for the TLS certificate-pinning workaround this needed — Avast Mail
  Shield locally intercepts the connection and IT access wasn't available to add an exclusion;
  the pinned cert needs renewing before 2026-10-06). **Broke after Avast re-issued its cert on
  2026-11-05** (new fingerprint → every IMAP connection refused); re-pinned 2026-11-09, next
  expiry 2027-02-03. Avast re-issues about every 90 days, so this recurs until IT adds a Mail
  Shield exclusion for `mail.bpa.lt`.
- **Duplicate-order policy: state-aware, not presence-aware.** Previously, a plate already
  present anywhere in today's Excel silently blocked any repeat (`ordersExcel.js`'s
  `allKnownPlates()`), while `orderStore.ensureOrder` did the opposite — it always created a
  fresh record for a repeat plate from a new message-ID (by design, so a truck doing two
  legitimate trips got two records). The gap between those two rules let a still-open truck
  become a visible duplicate in the Pipeline whenever the *same* booking got re-parsed from a
  new message: Transwina reply-threads routinely re-quote earlier bookings, which re-triggers
  extraction of the same plate under a new message-ID, and this session's Gmail→IMAP cutover
  itself produced a one-time wave of these (email already processed by Gmail, then re-fetched
  and re-processed again under a new IMAP UID once Gmail was retired mid-session). Fixed by
  making both `ensureOrder` and `appendOrderRow` check `orderStore.activeOrderForPlate()` first:
  a plate with any open (non-`done`/`cancelled`) order today is blocked outright, regardless of
  source email; only once that order is closed does a repeat plate count as a legitimate second
  trip and get its own record. Cleaned up 9 pre-existing duplicate/mixup records from today's
  data as part of this fix (8 were the Gmail/IMAP cutover artifact described above; one plate,
  `MGP677//RP152`, had a genuine cross-thread cargo mixup — two records claimed gMOP/MOP potash
  and one claimed DAP 18-46 — resolved as DAP per operator confirmation, not guessed).
- **Follow-up same day: `NHY624//UL387` still showed 2x after the dedup fix above.** Root cause
  this time was upstream of dedup — a Helm AG "customer name change" email quoted a multi-week
  table of already-arranged loadings (dates 23–31 July) and the AI extractor pulled all ~17
  trucks in it out as if they were fresh orders (it correctly created only 15 records, not 17,
  for reasons unrelated to this fix). 14 of the 15 phantom orders had already been cleared via
  the new **Cancel once** button before this was reported; the 15th (`NHY624//UL387`) escaped
  because a genuine terminal@bpa.lt gate-pass confirmation — meant for the *real* order, already
  `done` — landed 2 seconds after the phantom was created and `activeOrderForPlate` misapplied it
  to the phantom instead, since the real order was no longer "active" to match against. Fixed
  the extraction side in `aiExtract.js`'s prompt: an email whose own text is correcting/recapping
  already-arranged loadings (not issuing a fresh instruction) is now explicitly non-relevant,
  even when it lists real plates. **First version of this fix caused a real regression** — it
  made the model under-extract genuine same-day multi-truck batches (Scandagra's "Pasikrovimas
  x2/x3/x4" emails dropped to 1 truck each) — caught by regression-testing against known-good
  emails before shipping, and fixed by making the instruction contrast explicitly against normal
  multi-truck loading lists rather than reasoning from date patterns alone.
- **Server crash on a transient IMAP disconnect, fixed.** Found 2026-08-04: the background
  auto-poll timer died with an uncaught `ECONNRESET` and took the whole Node process down with
  it — no auto-restart, so the app just stayed dead until manually noticed and restarted.
  Root cause: `imapflow` emits a socket-level `error` event separately from rejecting the
  in-flight operation's promise, and an `EventEmitter` `error` event with no listener is fatal
  in Node by default. Our own try/catch around each poll already handled the promise-rejection
  side fine; the raw socket event just had nothing listening for it. Fixed with a listener on
  the client in `imapMail.js`'s `withClient()` that logs and swallows it instead. No process
  supervisor exists yet (`node --use-system-ca src/server.js` run directly) — a future crash
  from an unrelated cause would still require a manual restart.

### Remaining gaps
1. **Mail intake is still read-only.** IMAP connects read-only (`EXAMINE`) and has no send
   capability — cannot send the final PRK handoff (Phase 3) or any other outbound mail. No longer
   believed to block the bulk "order loading" step — see the gate-pass note above. Outbound is
   planned as **drafts appended to the IMAP Drafts folder** (D7, 2026-11-09 — replaced the
   earlier Outlook COM plan); the operator sends them. Tracked as A19 in the current-priority
   checklist.
2. **Packaging specifics hardcoded.** Bag weight is a literal `600`; payer `LT242134730` and
   terminal are hardcoded in the form filler. No per-client/cargo/packaging rules layer. (The
   dashboard's gross-weight helper uses the same hardcoded `600` — one hardcode, two call sites
   now, worth consolidating when this gets a real rules layer.)
3. **PRK numbers are not captured at save time.** `docs.PRK.number` in the order store is
   always `null`. This is also why the delete-sweep can only match by plate (see "End-of-day
   status sweep" below).
4. **KIPIS password needs rotating** — it was hardcoded and printed to logs before being moved
   to `.env`; moving it doesn't undo that exposure.
5. **`gate_pass_ordered` orders never get auto-filed once their weight is known.** The queue
   worker (`nextReadyNonBulk`) excludes every BULK order unconditionally, regardless of state —
   there's no "BULK order with weight now entered → eligible to file" transition back into the
   automated queue. Right now the operator must file these manually via RUN PRK.
6. **No undo on the manual Done button.** Once clicked, only a direct data edit can revert it
   (done twice already this session, correcting mis-clicks/mis-corrections).

~~Weight never captured~~, ~~KIPIS flow never submits (`page.pause()`)~~ — both fixed;
see Phase 1.

---

## Phase 1 — Finish one packaged order end-to-end through KIPIS  ✅ *(DONE)*
*Goal: a packaged plate goes capture → filed PRK in KIPIS, no manual Excel editing,
no `page.pause()`.*

- ✅ **Weight capture:** AI extraction returns weight directly (regex fallback also handles
  `24t`/`24000 kg`/`24 000 kg`, and treats a bare `600`/`600kg` as the bigbag signal, not
  the total).
- ✅ **KIPIS submit:** `page.pause()` is gone. The flow fills the form, runs the AI completion
  check, and presses `Saugoti` (real draft, `KIPIS_DRY_RUN=false`) — never `Pateikti`.
- ✅ **Idempotency:** `doneTracker` + the order state store; a plate already filed is skipped.
- ✅ **Selector resilience:** rebuilt against real KIPIS quirks — two-level headers, rowspan
  sub-rows, `Krauti iš`/`į` ambiguity, JSF `_id…:0:`/`:1:` siblings — all documented in
  `KIPIS_skills/PRK/steps.md` with the fix, not just the symptom.
- ✅ **Dry-run toggle:** `KIPIS_DRY_RUN` env var, currently off (drafts are real).

## Confirmed-sender gate — anti-spoofing control  ✅ *(SHIPPED)*
*Goal: a forged/spoofed order email must not reach an auto-filed PRK. Sender addresses are
spoofable and being in the sender "Check" column was never proof of trust — unknown senders
auto-add themselves there. This closes that gap before any autonomous filing goes live.*

- A **separate, explicit confirmation record** (`config/confirmed_senders.json`) is the only
  thing that authorises auto-filing — distinct from the old Check/Not-Check classification.
- New orders from an unconfirmed sender land at **`needs_human`** and are never queued; the
  dashboard's **Awaiting confirmation** panel groups them per source email with **Confirm
  sender** / **Confirm once** / **Never** actions (`senders.js`, `orderStore.js`
  `pendingConfirmations`/`applyToMessage`/`applyToSender`, `POST /confirmations/decide`).
- The queue worker (`/queue/process-next`) only ever picks `ready` orders, so an unconfirmed
  order structurally cannot be auto-filed.

## AI operator task list  *(BUILT, then REMOVED FROM THE UI — 2026-07-30)*
*Goal: a live, right-hand panel listing the concrete actions a human still needs to take.*

- On demand, the current order state was sent to the **OpenAI API**, which returned a JSON list
  of human tasks (file PRK, fill missing cargo/weight, send bulk order email, enter weight,
  print/email PRK). Rendered in a sticky right-side panel, refreshed by a button.
- The dashboard's Tasks panel was removed during a UI cleanup pass — it was one of several
  panels operators found cluttered the daily workflow, and nothing downstream consumed the
  generated list automatically. The module (`src/core/aiTasks.js`) is still on disk, unwired
  from `server.js`, in case this gets rebuilt with a narrower scope later.
- **Far down the line:** if rebuilt, prefer a *deterministic* task generator (derive the same
  list from order state with rules) as a token-saving default, keeping the LLM as an optional
  enrichment.

## Containers Smeltė → Ro-Ro (BL files)  *(BUILT 2026-12-08 — KIPIS steps not yet run live)*
*Owner's request 2026-12-08.* Workflow: `workflows/container-smelte-to-roro.md`. KIPIS steps:
`KIPIS_skills/Container/steps.md`. Dashboard: **Containers** page.

**Done:**
- One file per BL, with a row per container.
- The mail check reads, for each BL: plates, PTAs, attachments (all open from the page), the BL
  scan (OCR) and MSC's Arrival Notice (ETA, vessel, kg).
- BLs found in mail wait for **Track this BL**.
- A container turns red when it has no plates on or after the ETA.
- Title Page (Nitrabor template), one per BL with all its containers (owner, 2026-12-08). The
  list wraps and the rows shrink, so 14 containers still fit on one page. CMR per truck.
- PTA accept on the operator's click (RULES.md Rule 1a, owner 2026-12-08).
- Loading PRK up to Saugoti, on the shift timer or "Fill now".
- Unloading PRK (Iškrovimo PRK) on the operator's button.
- Previews of the customs, Ro-Ro and dispatch emails, sent on the operator's Send.

**ETA decision (2026-12-08):**
- MSC's API needs company onboarding, and Hapag's API needs registration. Neither has an MCP.
- msc.com returns 403 to an automated browser. We do not work around it.
- The ETA therefore comes from the Arrival Notice email, or is typed by hand.

**Open:**
- [ ] First live run of acceptPta, fillLoadPrk and fillUnloadPrk on MSMU1494481 and MSBU1886869
  (expected 2026-12-09). Verify the PTA print path, the "Vietų" column and the menu labels.
- [x] Stage picker per container (owner, 2026-12-08) for work done outside PortSystem.
  Moving a container to a stage marks the stages before it done; past "Accept PTA" it marks the
  PTA accepted. Code: `STAGES` / `nextStep` in `containerFiles.js`.
- [x] MEDUJW175452 set by the owner's word (2026-12-08): MEDU5906388 is unloaded (Done, loading
  PRK 261207-007727) and MSBU3139559 is on the way (loading PRK 261207-007733, waiting for the
  Unloading PRK). Both PRKs were checked in KIPIS: status Vykdomas, container on the PRK. A PRK
  status read now also checks that the PRK names the container (`prkStatusFor`), and
  "Vykdomas" counts as submitted.
- [x] Track this BL → Playwright reads MSC's tracking page (cookies rejected, BL pasted, Enter)
  and records the arrival or ETA (owner, 2026-12-08). Verified live: MEDUJW175452 discharged
  2026-12-06. A fresh Chromium got 403 from MSC's TrackingInfo call in testing, but PortSystem's
  own browser profile got through. If MSC starts refusing it, the check stops and asks for the
  ETA to be typed; no workaround.
- [ ] Hapag-Lloyd ETA: does Hapag send an arrival notice email? If so, add its parser.
- [ ] Optional: apply for the MSC Track & Trace API (company onboarding) if Arrival Notices
  prove late.
- [x] BDK number per container on the Title Page (owner, 2026-12-08). It is read in KIPIS
  (PTA → Susiję dokumentai → BDK → Kroviniai, read-only, `readBdkRefs`) by the Accept PTA click,
  with no button of its own. Accept PTA now comes before the Title Page, and the Title Page
  needs it for every container. Verified live on MEDUJW175452 (261204-004140-BDK/81, /299,
  /313, /372).

## KIPIS record mode — developer window  *(BUILT 2026-12-07, live)*
*A way to build new automations from a demonstration (RULES.md Rule 5).* Decided with the owner
2026-12-07: a switch-on recorder, not an always-on click log, in a separate developer window
reached by a faint "dev" link in the dashboard's bottom-right corner. A recording is one
**workflow** (name typed by the operator) through several KIPIS documents (PTA, PRK, PVZ, …, added
as they come). **Only KIPIS is recorded and nothing is pre-made:** the email and paper parts of a
workflow are described to Claude Code, which builds the whole workflow; no workflow definitions
live in the app (a pre-seeded workflow with email/document stages was tried and removed the same
day).
Built:
- `KIPIS_skills/recorder.js`: an in-page script on every KIPIS page (context init script) sends
  clicks, field changes, Enter presses and a field map of each new page to the server through
  `context.exposeBinding('__kipisRecord')` (`src/core/browser.js`), kept under the current
  document, only while a recording runs. Each step: who did it (`you` / `auto`, from the guard's
  automation flag), a suggested stable selector (the meaningful tail of a JSF id/name, a button's
  value, else its label — generated `_idNNN` ids skipped; a selector matching several elements is
  flagged), label, value and the data-table row. Pateikti / Anuliuoti clicks are marked HUMAN
  ONLY. Password fields and anything on the login realm (`/auth/realms/`) are never stored.
- Optional notes typed during the run ("container number is from the PTA").
- Saved to `data/recordings/<time>_<workflow>.json` plus a `.md` (steps in order with their
  document, then KIPIS page maps in the `PRK/maps` layout) on Stop. Local only; nothing is sent out.
- `/dev.html` + `src/routes/devRoute.js` (`/dev/rec` + `/start`, `/doc`, `/doc/switch`, `/note`,
  `/stop`, `/dev/recordings[/:id][?format=md]`).
- Tested offline (headless Chromium, local page) and with a read-only list read on live KIPIS.

**Workflows** are written up in `workflows/<name>.md`: the email part from the owner's description,
the KIPIS part from the recording.
- **Yara truck incoming non-EU** (`workflows/yara-truck-incoming-non-eu.md`, 2026-12-07,
  *MAIL PART BUILT, live; KIPIS part by Claude Code through the step endpoint — to be proven on the
  next truck*): ANT VARTU email from Ro-Ro dispatch → CMR number from the scanned CMR → Yara's
  "PO … DOCS" email → Yara UK's invoice page cut out of the scan → reply to ANT VARTU with it
  ("Prašau atspausdinti ir perduoti vairuotojui."); KIPIS: VZT, PRK, BDK (recorded, cleaned).
  - `src/core/incomingTrucks.js` — store `data/incoming/trucks.json`, files in
    `data/incoming/<id>/` (`dispatch__`, `client__`, `ours__`). Runs at every mail check (timer and
    Check mail, from `gmailRoute.checkMail`), read-only on the mailbox; never fails the mail check.
  - `src/core/ocr.ps1` — Windows' built-in OCR for the scans (CMR number, the "Invoice 10…" page).
    Local, no new dependency, nothing leaves the PC.
  - `src/core/titlePage.js` — the **Title Page** (PRAŠYMAS-PERKRAUTI PREKES), recreated from
    `Y:\YARA\YARA\RO-RO ISKROV\AM į SANDELI IS UK - Gordej.doc` with pdf-lib + Verdana.
  - `/incoming` routes (`src/routes/incomingRoute.js`); dashboard kind **Incoming** next to
    Bagged / Bulk: the truck's VZT/PRK/BDK numbers, files by source, Title Page, reply with Send
    (mail only on the operator's Send, SECURITY.md §5), Mark done / Reopen. A truck is done when the
    reply is sent, all three numbers are in and the Title Page is made: green, at the bottom, kept.
  - `POST /dev/kipis/step` (this PC only): one KIPIS step per call — `open` by number, `click`,
    `fill`, `select`, `check`, `press`, `text` — under the KIPIS lock, inside `withAutomation()`,
    every click/press through `assertNotPateikti()`. For Claude Code to drive the workflow. Send
    non-ASCII selectors as a UTF-8 file body (`--data-binary @file`): Windows curl mangles `-d`.
  - Backfilled 2026-12-07: truck MHO004//TO826 (LT 4503470820) caught by the scan, VZT/PRK typed,
    BDK 261207-003365-BDK read from the PRK's Susiję dokumentai, Title Page made → done.
  - **Goods names keep the market** (owner, 2026-12-07: "EE/LT/LV … specify which market the goods
    are for"): the TAD drops it, so it is read by OCR from the CMR and Yara's scan and put in front
    (`LT/LV ZEATREL 10L`, `EE/LT/LV MANCOZIN 5L`, `UA BRASITREL PRO 10L`). OCR cached in
    `data/incoming/<id>/ocr.json`. A name typed in the dialog is kept.
  - **PRK to the dispatch** (owner, 2026-12-07): Send email on the card / in the dialog, in the
    loading trucks' email window. `POST /incoming/:id/prk-pdf` fetches the PRK PDF from KIPIS (KIPIS
    lock) and keeps it with the truck; the draft (unloading request in the office's style, goods
    with market, pallets, kg) is editable; Ro-Ro by default, KKT selectable; logged to
    `data/dispatch_sent.jsonl`. The truck is done only after this email too. Card route: Gate, Docs,
    Invoice, VZT, PRK, Email, BDK, Title Page.
  - Open (owner): packaging PB vs PD; the LRN suffix `-03`; KIPIS receiver = CMR consignee?; the
    dispatch email's wording (no earlier office email of this kind was found to copy).
  - **KIPIS by Playwright** (owner, 2026-12-07: "you shouldn't be doing the VZT, Playwright
    should"): `KIPIS_skills/Incoming/incomingKipis.js` + `steps.md`. The server fills the VZT,
    then the PRK from the submitted VZT, up to Saugoti, in the shift tick (one KIPIS action per
    tick, window free and quiet for a minute; statuses read every 3 min) or from the truck
    window's **Fill in KIPIS now**. Read-back before each Saugoti (Rule 3); a missing value stops
    with the reason (Rule 4); a stopped run is not retried by the timer, only by **Try again**
    (Rule 6). Log `data/incoming_kipis.jsonl`. HS code editable per goods line. First run: LT
    4503472855 → VZT 261207-006054-VZT (one stop on the HS dialog before any save, fixed).
    BDK added the same day (non-EU, from the submitted PRK): LRN = plates, and if KIPIS says it
    exists, plates-01, -02 … -09 (owner). First run MBY004//OD004: plates and -01 refused, -02
    saved 261207-006350-BDK. Fixes from that run: a submitted PRK reads "Priimtas sprendimas"
    (now counted as submitted); the Forminti dialog is shown by script (wait for it); BDK header
    status ends at a tab (weekday, name followed); KIPIS's refusal wording kept on the truck.
    Owner decisions: receiver = CMR consignee (box 2, not box 3
    place of delivery); `Pavojingas` stays unticked for UN3082; **no net weight in KIPIS** (the
    VZT gets gross and places only; 261207-006054-VZT still had net, submitted before the change).
  - **Matching by number** (owner, 2026-12-07, truck LT 4503472855): every dispatch email with a
    PDF (last 3 days) is OCR'd once (`seenDispatch`); a scan with a known truck's number adds its
    PDFs to that truck whatever the subject ("RE: ANT VARTU 3"); an ANT VARTU email with a new
    number starts a truck. Yara's documents: only an email with PDFs counts (a "YARA VITA 2026"
    email that only mentioned the number was taken, which also marked the truck EU by mistake).
- **Yara truck incoming EU** (`workflows/yara-truck-incoming-eu.md`, 2026-12-07, *BUILT on the
  same code, not yet seen on a real truck*): the non-EU workflow without the invoice reply to ANT
  VARTU, without `BDK` in the PRK's Kita procedūra and without the BDK. `eu` on the truck: set
  from the TAD sender's country (EU member → EU), or EU when Yara's documents have no TAD;
  switchable in the truck window (Goods: Non-EU / EU, kept as `euByHand`). Done = VZT + PRK + PRK
  email + Title Page; card route Gate, Docs, VZT, PRK, Email, Title Page; the Title Page leaves
  out the „N“-statusas line; the reply endpoints refuse an EU truck. With no TAD the goods are read
  from Yara's packing list (text) + pallets from the CMR scan (OCR). First case the same day: LT
  4503492130, Yara Vlaardingen (NL) → Yara Suomi GEE Klaipėda, caught as EU; its VZT
  261207-005466-VZT filled by Claude Code through the step endpoint up to Saugoti (cargo status
  `C`, no procedure, CMR values), submitted by the owner; PRK 261207-005499-PRK filled from it
  the same way, Kita procedūra empty, up to Saugoti; PRK email sent to Ro-Ro 14:27 → done. Fixed:
  the incoming email opened on the terminal left from the last loading-truck email (KKT); it now
  always opens on Ro-Ro.
  - Weight was wrong (CMR goods line 1944 without the 36 kg pallets line; owner: take weights
    from the packing list): PRK and VZT annulled by the owner, redone with 1990 gross / 1872 net
    (VZT 261207-005676-VZT, PRK 261207-005712-PRK). The dispatch email now counts only if it
    carried the truck's current PRK: a redone PRK makes the truck ask for "Send the corrected
    PRK" (subject "PATAISYTA – …", names the annulled PRK); earlier sends kept in
    `dispatchEarlier` and shown greyed in the truck window. SECURITY.md §5: once per PRK.
    Corrected PRK sent 14:40 → truck done. Goods weight/pallets are now editable through
  `POST /incoming/:id` (`items[i].gross/packages`). Fixed in `/dev/kipis/step`: the option
  matcher collapsed the letter "s" instead of whitespace (`/s+/` → `/\s+/`).
  - Open (owner): the goods name (packing list vs CMR) and HS code for EU goods; the VZT cargo procedure
    block for EU goods (no transit MRN); what, if anything, replaces the „N“-statusas line.

**Planned workflow — Konteinerio pergabenimas** (container transfer between terminals; owner,
2026-12-07): find the PTA number, shipping/cargo documents and truck plates in the email → accept
the PTA in KIPIS → PRK for loading onto a flatrack at Smeltė/KKT → PRK numbers to customs for
confirmation → title page on our template → notify our terminal of the incoming containers →
plates and containers in a separate dashboard window. The owner records the KIPIS part; the rest
is built with Claude Code. Open when building: whether accepting a PTA may be automated (RULES.md
has no PTA rule yet), recipients, the template's location; mail is human-pressed (SECURITY.md §5).

## HELM AG stock ledger  *(BUILT 2026-11-18 — needs a server restart to go live; D14)*
*What came in and went out per vessel / B/L / product / packing for HELM AG, **by documents**
(the amount on site may differ).* Built:
- `src/core/helmStock.js` + `data/helm_stock.json`: the ledger. Imported once from the office's
  workbook (`node src/core/helmStock.js import "<file>"`; refuses to overwrite without
  `--replace`). 64 blocks, 6 896 truck lines from 2023; every block balance, the stock total
  (24 886 483 kg) and all 8 release remainders matched the workbook's own figures on import.
- **Done → line**: `orderStore.setState` (and the print-step close in `setPrinted`) calls
  `recordDone`; leaving Done calls `unrecordDone`. A truck PortSystem filed (`loadsFrom.owner ===
  'Helm'`) is placed on the active block with its vessel + product + packing (terminal KKT/RORO
  splits ULSAN-style twins): date = Done day, qtty/gross/netto from the bag size (`(600/601 kg)`,
  `(500/501 kg)`) or the bulk weight, customer in the report's own spelling, contract = release
  no., consignment = our CMR no., WHS from the block. Other owners are ignored. A truck filed
  outside PortSystem whose cargo is in an active Helm block, or one that fits 0 / 2+ blocks, waits
  on the page for a person (never guessed).
- `src/core/helmStockExcel.js`: the Excel in the workbook's layout — STOCK (ARRVL row, truck rows
  with `=A{prev}` / `=I*601` formulas, balance row `= arrival − SUM(trucks)` with STOCK while
  active, SUBTOTAL row, filter, frozen header, original column widths and cell styles), Sheet3
  (in stock now) and Sheet4 (per release: handed over, left). Formulas carry cached results.
  Round trip checked: export → re-import = 0 differences.
- Page `/stock.html` (nav "HELM stock"): trucks waiting for a block (Add / Not Helm), active
  blocks with their lines (one Edit button per block turns its shown lines into inputs; ✕ marks a
  line for deletion; Save sends only the changed lines — 2026-11-19), storage place,
  close/reopen a block, releases,
  new arrival form, closed blocks; Download Excel (`/helm-stock/export.xlsx`).
- Today's (2026-11-18) Done trucks were run through it: OL8618, AIT566 (Baltic Fert MAP, release
  293226) added; LZR295 (SMOP, filed by hand) waits for a person.
- [x] **Loading Date = the day the CMR was emailed — 2026-11-24 (owner: "the logs [must] be
  changed according to the date of the sent CMR … each release has a batch of CMRs sent",
  17:00–20:00).** terminal@bpa.lt answers each release thread every evening ("RE: Release 273870",
  `273870.pdf` = scans, one page per truck; "CMR(s) for N truck(s). Release-Nr: …, left to
  discharge …") and keeps a copy in INBOX. All 16 batches of 10.11–23.11 match the hand-kept
  report's dates and counts exactly (e.g. 10.11: 256589 ×14, 291568 ×2, 273870 ×2). So a Done
  line's date is provisional: `src/core/cmrBatches.js` reads our own batch emails of the last 14
  days (one IMAP search; only unapplied ones are fetched) and re-dates the N oldest Done lines of
  that release written before the email and not yet in a batch (`line.cmr`, old date kept in
  `doneDate`; a date set by hand — `dateManual` — is kept). The PDFs have no text, so trucks are
  matched by release + count, not by plate. Runs on every RECHECK (not awaited), on opening the
  HELM stock page (waits ≤ 8 s) and before the Excel export. Applied 2026-11-24: MLL364 19.11 →
  20.11; OL8618, AIT566 (18.11) and MLL371 (23.11) confirmed; MML743 (Done 23.11, not in 23.11's
  batch of 1) shows "CMR not sent" until its batch goes. Applied batches are kept in
  `helm_stock.json` → `cmrBatches`. Limits: a truck marked Done only after its batch email went
  is not matched to it (fix its date by hand); the Truck log / day files keep the order's own day.
Still open:
- **The stock server (192.168.1.146) still reads the hand-kept file** for Sheet3/Sheet4, and the
  PRK lot/release choice reads that server. Once staff stop editing the Excel it goes stale —
  either save PortSystem's export where that server reads it, or point `stockCache.js` /
  `owners.js` at the ledger. To decide with the operator.
- Bulk weight entered *after* Done does not update the line (edit it on the page).
- EMPTY BB / PLOMBOS sheets and the Yara GBL report are not in it (open question in D14).

## KIPIS PRK-list reader + end-of-day `Šalinti` sweep  *(PARTIALLY BUILT)*
*Goal: a reliable answer to "does a PRK already exist for this truck, and what is its status?",
and at end of shift, delete the `Ruošiamas` drafts the terminal never used.*

**Decisions taken:**
| Question | Decision |
|---|---|
| Button | **`Šalinti`** (delete) for `Ruošiamas` drafts. `Anuliuoti` is for submitted documents — **human-only, never automated** (RULES.md Rule 7) |
| Scope | Only PRKs **PortSystem created** *and* whose truck was **due today** — never a human's draft, never a draft pre-made for tomorrow |
| Autonomy | ~~Propose, human confirms~~ → **automatic daily cleanup of drafts 2+ days old**, approved in advance by the operator (2026-11-10); every deletion logged |

**Built and validated** (`KIPIS_skills/PRK/exportPrkList.js`, `prkLedger.js`):
- The document-list screen is mapped (**Prašymai krovai**, reached via the left shortcut or
  **Krova → Prašymai krovai** — navigation is stateful JSF, a direct URL lands elsewhere).
- `readFullPrkList()` reads the list straight from the rendered DOM table (no download/export
  needed — an XLS-export path was tried and dropped as unnecessary). Auto-detects KIPIS's own
  server-side row cap and re-queries at a higher limit rather than silently truncating, capped
  at `MAX_LIMIT = 500` (a full day's volume; raising it has a real memory cost).
- `findDeletable()` applies the Rule 7 gate (status, ours-today via the order store, human
  approval placeholder) and was validated against a **live** `Ruošiamas` draft — correctly
  found it and correctly blocked it (hand-made, not machine-filed → not deletable).
- `POST /prk/export` exposes this; **read-only**, deletes nothing.

**Not yet built:**
- **No persisted ledger file** (`data/prk_<date>.json`) — every call re-reads KIPIS live. Fine
  for the sweep; will matter once other code needs the list without a round-trip.
- **PRK numbers still not captured at save time**, so matching a document to an order is
  **plate-only**. A machine-filed PRK that saved before its transport row was added would have
  no plate and could never be matched — see Phase 2 below.
- **Dedup-before-filing is not wired up.** The reader currently only feeds the delete-sweep
  check; filing still relies on `doneTracker` alone, so a PRK filed manually outside the app
  would not block a duplicate auto-file.
- ~~The actual `Šalinti` click~~ and ~~a dashboard UI~~ — **BUILT 2026-11-10** (operator: a
  button; only PortSystem's drafts; keep drafts for later trucks; no second approval — the press
  is the approval; RULES.md Rule 7 updated). `KIPIS_skills/PRK/prkDelete.js`: open by number via
  Universali paieška (verified live, read-only), header must show that number + Ruošiamas, derive
  the `:1:` sibling of Pateikti and click it only if labelled `Šalinti`, same in the confirm
  dialog (reason filled), check the header no longer shows the draft. `sweepDrafts`: KIPIS PRK
  list → Ruošiamas drafts whose number PortSystem saved on an order **2+ days old**
  (operator, 2026-11-10: "leave them hanging and auto delete in two days if unused — we never
  use PRKs older than two days, it is always for today or tomorrow"). **Runs by itself** once a
  day, the first time after 06:00 that KIPIS is open and idle; retried hourly until a complete
  run; last run in `data/prk_cleanup.json`, shown under "Waiting for you" with *Run cleanup now*
  (`orderStore.prkNumbersFiled`, history "PRK draft saved" — a PRK merely found in KIPIS is
  excluded) → delete one by one, stop at the first failure; each deletion logged to
  `data/prk_deletions.jsonl` and its order set `cancelled`. Dashboard: *Run cleanup now* (with a
  browser confirm) and the last run's result. Mock-tested (deletes on the real layout; refuses swapped buttons and
  submitted documents; Pateikti never pressed). **Live 2026-11-10:** the full PRK list is past
  KIPIS's 500-row cap, so the sweep first sets the list's *Būsenos* filter to Ruošiamas (27
  drafts: 14 PortSystem's, 13 colleagues' back to 2019 — left alone). `POST /prk/delete` (one
  draft, same gates) refused a colleague's draft and deleted GRJ153//FF276's 261110-003794-PRK:
  searching it afterwards gives KIPIS's error page and it left the Ruošiamas list. The truck was
  re-filed as 261110-003968-PRK. The dashboard button itself has not been pressed yet.
  Matching is now by PRK number (captured at save, A4), not plate. Open: orders have no due
  date; the age is the order's arrival day. Needs KIPIS open (MFA) to run — a day with KIPIS
  closed is caught up the next time it is open.

## Batch pre-made PRKs for packaged cargo  *(PARTIALLY BUILT — one-at-a-time exists)*
*Goal: every non-bulk order has a PRK pre-created in KIPIS, ready for the user to open, check,
submit and print — no per-truck clicking.*

Confirmed: KIPIS **"Saugoti" saves a reviewable draft** — the operator opens, checks, then
submits and prints. So pre-making is safe: a stray duplicate is a draft the user can delete,
never a live filing.

**Built:** `POST /queue/process-next` (+ *Process next PRK* dashboard button) takes the oldest
**confirmed-sender**, `ready`, non-bulk order and files it — one click per PRK, but still one
click per PRK.

**Not yet built:**
1. A true batch loop: iterate **all** eligible non-bulk orders in one call, not just the next
   one.
2. Record the created PRK number against the plate (blocked on Phase 2 below — the number is
   not captured at save time yet); flip the order to "premade — needs review" in the UI.
3. Continue past per-order errors; return a summary (made / skipped / failed).
4. UI: a single "PRE-MAKE ALL PRKs" action + a per-order "premade" badge.

- **Dedup:** currently `doneTracker` + the order store (skip plates already filed via the app).
  The PRK-list reader above upgrades this to also catch PRKs filed manually / outside the app —
  not wired up yet (see previous section).

## Phase 2 — Capture the generated PRK document
*Goal: after filing, grab the KIPIS-generated PRK (number + PDF) as the handoff artifact.*

- Trigger / locate the generated document ("Versija spausdinimui" / važtaraštis).
- Download the PDF to `downloads/`, record the document number against the order.

## Phase 3 — Document handoff: print + email (packaged path)
*Goal: generated PRK auto-printed AND emailed to terminal dispatch.*

- **Print:** silent Windows print to the configured printer.
- **Outbound as an IMAP draft** (D7, replaced Outlook COM) → the PDF to a dispatch address
  resolved from a routing table (per terminal / cargo), templated subject + body, saved to
  Drafts for the operator to send. Tracked as A19.
- Audit log of every send (recipient, document, timestamp) — this is a customs workflow.

## Phase 4 — Bulk path  *(PARTIALLY BUILT — the state tracking and weight entry pieces exist)*
*Goal: support the bulk ordering sequence end-to-end.*

- ✅ **State tracking for "awaiting weight".** `gate_pass_ordered` (see "Current state" above) —
  a BULK order sits here between terminal's gate-pass request and the real weight being known.
- ✅ **Operator weight entry** in the UI — the Pipeline row-click modal's Weight field is
  editable and persists to Excel + the order store. (Gross weight is a separate, auto-computed
  helper field for bagged cargo, not the bulk actual-weight entry.)
- ❌ **Outbound "order loading" email to the terminal — turned out not to be needed.** Terminal
  sends its own gate-pass request to KKT dispatch; PortSystem only needed to observe that
  inbound, which required no send capability on our side. What Phase 3's outbound send is still
  needed for is the *final PRK handoff*, not the bulk gate-pass step this phase originally
  assumed it blocked.
- ❌ **Auto-file once weight is entered.** No transition exists yet from
  "`gate_pass_ordered` + weight now known" back into the automated filing queue — see remaining
  gap #5 above. Filing a bulk order once weight is known is still a manual RUN PRK today.
- Then file KIPIS with the entered weight + print/email PRK (print/email — Phase 3, not built).

## Phase 5 — The "what to do" rules brain
*Goal: per-client / per-cargo / per-packaging specifics are data-driven, not hardcoded.*

- Consolidate scattered logic (cargo.xlsx, Instructions.xlsx, hardcoded `600`, hardcoded
  payer/terminal) into one rules lookup: payer, instructions, terminal, bag weight, handling.
- **Confidence + human-in-the-loop:** flag low-confidence extractions (unknown sender, no
  cargo match, ambiguous plates) for one-click review in the UI instead of silent guessing.
- *(Optional first real use of AI):* LLM fallback extractor when regex fails — structured
  output with a confidence score, gated behind human review.

## Phase 6 — Status watch & escalation
*Goal: detect stalls in KIPIS and chase the responsible party automatically.*

- Poll KIPIS per filed PRK; persist a state machine (filed → accepted → loaded → …).
- SLA timers per state; on breach, notify customs / terminal / other party (email first).
- Operator dashboard with live status + overdue items.

## Phase 7 — Orchestration & autonomy
*Goal: queue-driven processing with approval gates, not click-per-plate.*

- Auto-advance ready orders through the pipeline; human approval only where confidence is low
  or customs/financial risk is high. Central audit log + retry/recovery.

## Phase 8 (far future) — AI phone agents
- Voice agents call dispatch/customs for Phase 6 escalations. Only after the state machine and
  notification layer are proven.

---

## Agent architecture — PortSystem as an office worker  *(DESIGN, decided)*

*Goal: the system does the daily manual labour — read email, fill KIPIS documents, send docs to
dispatch — and only escalates real decisions to a human.*

**Decisions taken:**
| Question | Decision |
|---|---|
| Execution model | **Hybrid** — LLM agents now, hardened into deterministic code per workflow |
| Outbound email | ~~Outlook COM drafts~~ → **IMAP Drafts folder** (D7, 2026-11-09) — draft only, the operator sends |
| AgentCreator autonomy | **Self-deploys, locked to dry-run** until a human promotes it to live |
| HUMAN routing | **AI decides**, human can override either way |

### The invariant: an order state store (build first, even in agent phase)

Agents must **not** message each other. Each advances an order's state in a durable, append-only
store. This is the seam that lets an LLM agent be swapped for generated code later without
touching anything else — and it is what gives crash recovery, idempotency and a customs audit
trail.

```
received → needs_human | ready → filing → drafted → verified
        → doc_captured → email_drafted → sent → confirmed → done | cancelled | failed
```

Each order: `{ plate, state, docs:{prk:{number,status}}, needsHuman, reason, history:[…] }`.
"Head confirms completion" = **reconciling state**, never an agent asserting it finished.

### Roles

| Role | Does | Today |
|---|---|---|
| **Head** | Intake (extract + relevance), route, flag HUMAN, reconcile at end of shift | `aiExtract` + confirmed-sender gate route to `ready`/`needs_human`; `orderStore` is the state; no end-of-shift reconciliation loop yet |
| **KIPIS** | Fills documents. Serialized — one browser session only | PRK fill+save done (deterministic, `isRunning` mutex); PRK-list read + Rule 7 delete-gate done (read-only); `Šalinti` execution not built |
| **Email** | Saves **IMAP drafts** (Drafts folder) with the document attached (D7) | Not started — A19 |
| **AgentCreator** | Records a workflow → emits `steps.md` + module → registers it in dry-run | `kipis-fill` skill is the seed; PRK's `steps.md` is the first real output of this pattern |
| **Verifier** | AI checks the work was done correctly | `checkPrk.js` (pre-Saugoti) exists; no post-hoc verifier against the live KIPIS status yet |

### Safety rails — structural, not prompt-based

Because AgentCreator writes code that drives a customs system, RULES.md alone is not enough:

1. ✅ **`safePage` guard** — `KIPIS_skills/safePage.js`, a capture-phase click listener that
   blocks any click/submit matching `/\bpateikti\b/i`, installed on every page `browser.js`
   creates. Verified: blocks `Pateikti` as both `<input>` and `<a>`, allows `Saugoti` and other
   buttons, re-arms across navigation (an earlier version that flagged `window`/`document`
   silently stopped guarding after the first navigation — fixed by flagging
   `documentElement`, which is what actually gets replaced when listeners are lost).
2. **Workflow registry** — every generated workflow has `mode: dry-run | live`. Self-deploy is
   allowed; **only a human flips it to live.** Not built — no AgentCreator-generated workflow
   exists yet beyond PRK, which was built by hand.
3. ✅ **One KIPIS session lock** — the existing `isRunning` mutex in `server.js` covers this.
4. **Drafts everywhere** — ✅ on the KIPIS side (`Saugoti` not `Pateikti`); email side = IMAP
   Drafts folder, never send (D7, not built — A19).
5. **Append-only audit log** — partially: each order's `history[]` in the state store is
   append-only, but there is no single unified log across orders/actions yet.

### Build order

**A — Foundations**
1. ✅ Order state store (`orderStore.js`). Audit log is per-order `history[]` only so far, not
   a unified log.
2. ✅ `safePage` Pateikti guard.
3. Email draft helper — now an **IMAP Drafts-folder** append (D7, 2026-11-09), not Outlook COM.
   Tracked as A19.
4. KIPIS document ledger — **partially built**: live PRK-list reader + Rule 7 gate exist and
   are validated, but only feed the delete-sweep, not a pre-filing dedup check; no persisted
   ledger file. See "KIPIS PRK-list reader + end-of-day sweep" above.

**B — Agents (hybrid)**
5. Head: intake → route → emit tasks — ✅ intake/route done (AI extraction + confirmed-sender
   gate); task-emission existed as the Tasks panel, removed from the UI 2026-07-30 (see above) —
   nothing currently consumes/emits a task list.
6. KIPIS worker: PRK via existing deterministic module — ✅ done; other types LLM-driven via
   `kipis-fill` — not started (PVZ/BDK/VZT).
7. Email worker: IMAP drafts (D7), document attached, recipient from a routing table — not
   started (A19).

**C — Hardening loop**
8. AgentCreator records each LLM-driven workflow → module + `steps.md` → registers dry-run —
   the pattern is proven manually for PRK; no automatic recorder exists yet.
9. Human promotes to live; AI demoted to Verifier for that workflow — not started.

**D — Shift autonomy**
10. 08:00–18:00 worker advancing ready orders; 18:00 reconcile + cancel unused PRKs — not
    started; depends on A3/A4 and the `Šalinti` execution step above.

### Open items

- ~~Which mailbox do outbound drafts come from?~~ Resolved by D7 (2026-11-09): drafts go into
  `terminal@bpa.lt`'s own Drafts folder over IMAP, the same account intake reads. Outlook COM is
  no longer used.

## Autonomous shift operation (the end game) — sequenced
*Goal: 08:00–18:00 the system files/creates documents and executes its own task list; the
operator only watches and handles flagged exceptions. At 18:00 it reconciles and cancels
unused PRKs. This refines Phases 6–7 into a concrete build order and depends on the KIPIS
ledger above.*

1. **Make tasks executable.** Map every task `step` to a machine action: `file_prk` → batch
   fill+save; `email_terminal` / `email_prk` → IMAP Drafts-folder drafts (D7 / A19, see the
   "Outbound email" decision above — the operator sends); `print_prk` →
   silent print. Steps with no automation stay as human tasks.
2. **Confidence gating.** Auto-execute only high-confidence items — **confirmed sender (built,
   see above)**, resolved cargo, existing vessel/stock, unambiguous plates. Low confidence →
   leave a human task instead of a silent guess.
3. **Shift worker.** A scheduler runs the pipeline on an interval during 08:00–18:00: ingest
   email → pre-make PRKs → send bulk order emails → advance ready orders. Idempotent, backed
   by `doneTracker` and the order store (a persisted PRK ledger is not built yet — see above).
4. **End-of-shift reconciliation (18:00).** Scrape every PRK filed today (reader exists);
   any still **`Ruošiamas`** that the terminal never used → **`Šalinti`** (delete), per Rule 7
   and with human approval — execution not built yet. A PRK that was actually **submitted**
   but unused is a different, harder case: `Anuliuoti` is **human-only** (Rule 7), so the
   autonomous worker can only flag it as a task, never annul it itself. Emit a shift report.
5. **Audit log.** Persist every automated action (file / save / send / print / cancel) with
   document, plate, status, timestamp — this is a customs workflow.
6. **Watch dashboard.** Some panel becomes the supervision surface: what the system did, what
   it is about to do, what needs a human — with one-click override. (The Tasks panel that once
   existed for this was removed for being cluttered before autonomy needed it — whatever
   replaces it here should be designed for this job specifically, not just resurrected as-is.)

## Cross-cutting (do alongside, not after)

- **Secrets:** ✅ done — KIPIS credentials moved to `.env` (`KIPIS_USER`/`KIPIS_PASS`), OpenAI
  key likewise. See `SECURITY.md`. **Still open:** the KIPIS password was exposed in logs
  before the move and should be rotated.
- **Per-phase verification:** manual UI + console check, per CLAUDE.md. No test suite exists,
  so the dry-run toggle (now `KIPIS_DRY_RUN=false` by default) and the AI completion check are
  the main safety nets.

