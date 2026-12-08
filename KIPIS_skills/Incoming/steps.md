# Incoming trucks — VZT and PRK (Playwright, up to Saugoti)

Code: `incomingKipis.js` (this folder). Run by the server (`src/server.js`, `incomingKipisRun`):
by itself in the shift tick (one KIPIS action per tick, only when the KIPIS window is free and you
have not used it for a minute), or from the truck window's **Fill in KIPIS now** / **Try again**.
Rules: [../RULES.md](../RULES.md) — Saugoti is the boundary, Pateikti and Anuliuoti are yours.
Workflows: `workflows/yara-truck-incoming-non-eu.md`, `workflows/yara-truck-incoming-eu.md`.

## Order on a truck

1. VZT missing → fill and save the VZT. Truck: "Check VZT … in KIPIS and press Pateikti".
2. VZT waiting → its status is read every 3 minutes; once Pateiktas → fill and save the PRK.
3. PRK waiting → same; once submitted the truck goes to **Send email** (dashboard, your Send).
4. BDK (non-EU only): once the PRK is submitted → fill and save the BDK; then its Pateikti.

## BDK steps (from the submitted PRK)

| # | Action | Selector | Value |
|---|---|---|---|
| 1 | open | Universali paieška → PRK number; status must be Pateiktas/Patvirtintas/**Priimtas sprendimas** (what a submitted PRK shows) | |
| 2 | click | `input[type=button][value="Forminti laikinąjį saugojimą"]`, **wait** for the dialog (shown by script, no page load), then its `input[type=submit]` of the same name; Prekės stays `Visos` | |
| 3 | check | `[id$=":bdk_info:prekesPateiktiAuto"]` | arrival = presentation time |
| 4 | select | `[id$=":bdk_info:ieBuvimoVietosKodas"]` | `LV0151 - Minijos g. 180, Klaipėda` |
| 5 | fill | `[id$=":bdk_info:deklarantoNumeris"]` (LRN) | the **plates**; Saugoti |
| 6 | if KIPIS says the number already exists | same box | plates + `-01`, then `-02`, … up to `-09` (owner, 2026-12-07: the LRN must be unique, the suffix is only for that) |
| 7 | | BDK number on the page → Ruošiamas | any other error stops with KIPIS's message |

The "already exists" message is matched loosely (`egzistuoja`, `unikal`, `jau yra/naudojamas`).
First real run (2026-12-07, MBY004//OD004): the plates and `-01` were refused, `-02` saved
261207-006350-BDK — so the match works. KIPIS's wording for each refusal is now kept on the
truck ("refused …"). If KIPIS words it otherwise, the run stops with the message — add it to
`LRN_TAKEN` in `incomingKipis.js`.

A run that stops (missing value, unexpected page, KIPIS error) writes the reason on the truck and
is **not** retried by the timer: a save that may have happened must not be repeated (Rule 6).
**Try again** clears it. Every attempt is logged to `data/incoming_kipis.jsonl`.

## VZT steps

| # | Action | Selector | Value — source |
|---|---|---|---|
| 1 | click | `text=Gabenimas`, then `td.kipisMenuItemText` "Važtaraščiai" | menu |
| 2 | click | `input[type=button][value="Sukurti"]`, `input[type=submit][value="Autotransporto važtaraštis"]` | |
| 3 | fill | `[id$=":avaz_informacija:originaloNumeris"]` | plates |
| 4 | select | `[id$=":avaz_informacija:krovosImone"]` | Klaipėdos konteinerių terminalas, UAB |
| 5 | fill / select | `[id$=":siuntejas:subjf-pav"]` / `…:subjf-valst` | sender short name / country (KIPIS name) |
| 6 | fill / select | `[id$=":gavejas:subjf-pav"]` / `…:subjf-valst` | receiver short name / country |
| 7 | select | `[id$=":pakrovimoValstybe"]` | sender's country |
| 8 | click | 2nd `input[value="..."][name*=":avaz_informacija:gavejas:"]` (Adresas) | |
| 9 | fill | `[id$=":gatve"]`, `[id$=":numeris"]`, `[id$=":pastoKodas"]`, `[id$=":miestas"]`, Saugoti | receiver address |
| 10 | Transportas | `Pridėti` `[name*=":avaz_transportas:"]`; `[id$=":transportasMarke"]` = " ", `[id$=":numeris"]` = plates; Saugoti | |
| 11 | Kroviniai, per item | `Pridėti` `[name*=":vaz_kroviniai:"]`; `[id$=":kr_informacija:pavadinimas"]` | goods name (with market) |
| 12 | | `…` `[name*=":kr_informacija:"]` → `[id$=":fKodas"]` = HS 6, Filtruoti/Atnaujinti, radio of the row `HS0000`, Pasirinkti | HS |
| 13 | | the truck's row (5 boxes `…:kr_informacija:…:0:…`): 1st gross, 4th places | |
| 14 | | `svorisBruto`, `vietuSkaicius` | **no net weight** anywhere (owner, 2026-12-07); entered net would have to be in both net boxes or neither |
| 15 | select | `[id$=":kr_informacija:pakuotesRusis"]` | `PB, Padėklas…` |
| 16 | EU | `[id$=":kr_informacija:statusas"]` = `C` | |
| 16 | non-EU | `procedurosTipai` = Tranzito deklaracija, `uzbProcedura` = Taip, `deklaracijosMrn` | MRN |
| 17 | check | read back name / gross / places; Saugoti; page says "Informacija apie krovinį išsaugota" | |
| 18 | check | "Bendras svoris bruto, kg" = sum of items; document Saugoti → number + Ruošiamas | |

## PRK steps (from the submitted VZT)

| # | Action | Selector | Value |
|---|---|---|---|
| 1 | open | Universali paieška → VZT number; status must be Pateiktas/Patvirtintas | |
| 2 | click | `input[type=button][value="Krauti"]` | |
| 3 | select | `[id$=":krovosImone"]`, `[id$=":paskirtiesVieta"]` | terminal, `Saugojimo vieta` |
| 4 | click | `input[type=submit][value="Krauti"]` | |
| 5 | fill (non-EU only) | `[id$=":prkr_info:kitaProcedura"]` | `BDK` |
| 6 | select | `[id$=":prkr_info:saugojimoVieta"]` | `Vieta Ro-Ro ir generalinių krovinių terminalo sand…` |
| 7 | check | `[id$=":prkr_info:patvirtintiKda"]` | |
| 8 | fill | `[id$=":prkr_info:instrukcijos"]` | BPA instruction text |
| 9 | check, Saugoti | read back Kita procedūra and instructions | → number + Ruošiamas |

## Not done by the code (flagged on the truck)

- Dangerous goods (a UN number on the scans, e.g. UN3082): `Pavojingas` stays **unticked**
  (owner, 2026-12-07) — not an omission.
- The receiver is the **CMR consignee** (owner, 2026-12-07), taken from the transit document's
  consignee, which matched CMR box 2 on both non-EU trucks so far. Not box 3 (place of delivery,
  e.g. "Yara Suomi Oy GEE Klaipeda Bonded, Minijos 180"), nor the Dangerous Goods Note or
  Certificate of Origin, which may name that delivery place as consignee.
