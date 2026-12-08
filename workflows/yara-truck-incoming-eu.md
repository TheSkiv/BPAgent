# Workflow: Yara truck incoming EU

A Yara truck with **EU goods** going into our warehouse at the Ro-Ro terminal. The owner
(2026-12-07) described it as the same as
[yara-truck-incoming-non-eu.md](yara-truck-incoming-non-eu.md), except for three things:

| | Non-EU (T1 transit) | **EU** |
|---|---|---|
| Yara's invoice to the dispatch (reply to ANT VARTU) | yes | **no** |
| PRK `Kita procedūra` (`[id$=":prkr_info:kitaProcedura"]`) | `BDK` | **left empty** |
| BDK (Laikinojo saugojimo deklaracija) | yes | **no** |
| Title Page `„N“- statusas` line | BDK number | **left out** (see open question 3) |

Everything else follows the non-EU workflow: catching the ANT VARTU email, reading the CMR
number, finding Yara's documents, the goods names with their market (`LT/LV …`), **VZT → PRK**
in KIPIS (each up to `Saugoti`; `Pateikti` is human-only), the PRK email to the dispatch (sent
only on the operator's Send), and the Title Page.

> Rules: [../SECURITY.md](../SECURITY.md) and [../KIPIS_skills/RULES.md](../KIPIS_skills/RULES.md).

## Steps

The VZT and PRK are filled by PortSystem (Playwright, `KIPIS_skills/Incoming/`) up to Saugoti;
the operator presses Pateikti. An EU truck with no HS code on its documents stops with "missing:
HS code" — type it in the truck window's goods line, then **Try again**.

1. ANT VARTU email caught; CMR number read (non-EU steps 1–2).
2. Yara's documents found and read (non-EU steps 3–4). The invoice may still be cut from the scan
   and kept with the truck's files, but it is **not sent**.
3. KIPIS **VZT**: same as the non-EU table, step 1, with these differences (first done
   2026-12-07, 261207-005466-VZT):
   - **weights from Yara's packing list** (owner, 2026-12-07): `TOTAL GROSS WEIGHT` (1990 kg).
     Not the CMR's box 11: there the goods line (1944) and the pallets line (`2 pallet … 36,00`)
     are separate, and taking only the first was wrong. Pallets from the CMR's box 7 (2), name as
     in box 9 (`ANTIBLOCK MINERAL 20L`); plates handwritten in box 23 (`AIH185`, no trailer);
   - **no net weight in KIPIS** (owner, 2026-12-07): both net boxes (the cargo's `svorisNeto`
     and the transport row's) stay empty. The first EU trucks had net in both; if net is ever
     entered it must be in both, or KIPIS refuses with "Nesutampa krovinio ir suminis transporto
     kiekis";
   - cargo line **`Statusas` = `C`** (Community goods; KIPIS defaults to `N`) — selector
     `[id$=":kr_informacija:statusas"]`, options C / N / X / T1 / TD;
   - **`Procedūros tipas` left `--`**, no MRN, `Užbaigti procedūrą` stays `Ne`: there is no
     transit declaration;
   - HS code from the goods (no TAD): YaraTera Antibloc Mineral is P₂O₅ + K₂O, no N →
     `3105600000` (confirmed by the owner).
4. KIPIS **PRK** from the submitted VZT: same as the non-EU table, step 2, **without row 5**
   (`Kita procedūra` stays empty).
5. **Send email**: the PRK to the dispatch (same email as non-EU step 7).
6. **Title Page**, without the "N"-statusas line.
7. Done: VZT + PRK + PRK email sent + Title Page. The truck turns green and moves to the bottom.

## How PortSystem tells EU from non-EU

`src/core/incomingTrucks.js` sets `eu` on the truck when Yara's documents are read:

- a transit document (`TadReport.pdf`) is there → by the **sender's country** (EU member state →
  EU goods);
- **no transit document** → EU goods (non-EU goods always come under T1).

The truck window has a **Goods** selector (Non-EU / EU) to correct it; a choice made by hand is
kept (`euByHand`). The card shows **EU** or **Non-EU**, and the route is shorter for EU:
Gate → Docs → VZT → PRK → Email → Title Page.

## Open questions (the owner's call)

1. **Goods name and HS code**: with no TAD, the goods come from Yara's **packing list** (text PDF:
   sender, consignee, description, total gross/net kg) and the pallets from the CMR scan (OCR,
   "2 pallet"). The packing list says `YT SUBSTRAFEED ANTIBLOC Mineral 36x20l`, the CMR says
   `ANTIBLOCK MINERAL 20L`, 72 cans. Which name goes into KIPIS, and where does the HS code come
   from? The **plates** are not on Yara's documents either: type them in the truck window.
Answered 2026-12-07: VZT cargo status `C` with no procedure — correct; Title Page without the
„N“-statusas line — fine; weights from the packing list; HS 3105600000 — correct.

## Cases checked

| Date | ANT VARTU | CMR | Yara docs email | Read | KIPIS |
|---|---|---|---|---|---|
| 2026-12-07 | 14:04 "ANT VARTU 2", 1 scan | LT 4503492130, Delivery 75805867 | 2026-12-03 "PO 4503492130 \| GEE DOCS \| ETA 07 DEC" (packing list, scan = CMR, no TAD, no invoice) | Yara Vlaardingen B.V. (NL) → Yara Suomi Oy GEE Klaipeda, Minijos 180; ANTIBLOC Mineral, 2 pallets, 1990 kg gross, 1872 net → EU | VZT 261207-005466-VZT saved by Claude Code (AIH185, C, 3105600000, 1944 kg, 2 PB), submitted by the owner 14:22; PRK 261207-005499-PRK saved by Claude Code (Kita procedūra empty, sandėlis, KDA auto, instructions), submitted 14:24 (PDF: status Bendrijos, confirmed automatically); PRK PDF loaded, Title Page made (no status line); email sent to dispecerine@ by the owner 14:27. **Weight wrong** (1944 = CMR goods line only; the 36 kg pallets line left out) → owner annulled the PRK and VZT; redone with the packing list's 1990 gross / 1872 net: VZT 261207-005676-VZT saved by Claude Code, submitted by the owner; PRK 261207-005712-PRK saved by Claude Code; Title Page remade (1990 kg); PRK submitted 14:39; corrected PRK email ("PATAISYTA", names the annulled 261207-005499-PRK) sent by the owner 14:40 → **done** |
