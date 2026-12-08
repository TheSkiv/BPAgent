const { sameCargo } = require('./stockCache');

// The two terminal dispatch addresses this business emails/receives from — confirmed by the
// operator: dispecerine@ is Ro-Ro, ktdispecerine@ is KKT. Shared here so gmailRoute.js's inbound
// gate-pass detection and the outbound draft-email feature both read from one place.
const TERMINAL_EMAILS = {
  roro: 'dispecerine@terminalas.lt',
  kkt:  'ktdispecerine@terminalas.lt',
};

// Everyone a dispatch email goes to, per terminal, and its Cc — the routing table (SECURITY.md
// §5: a draft's recipients come from here, never from an email's content). Taken from the
// office's own dispatch emails of 2026-11-10: KKT ones also go to the gate and two people.
const DISPATCH_RECIPIENTS = {
  roro: [TERMINAL_EMAILS.roro],
  kkt:  [TERMINAL_EMAILS.kkt, 'vidas@terminalas.lt', 'gates@terminalas.lt', 'lina.armonaitiene@terminalas.lt'],
};
const DISPATCH_CC = ['terminal@bpa.lt'];

// Bulk loading orders (no PRK yet — it follows once the terminal reports the loaded weight) go to
// a slightly different KKT list: vbs@ instead of lina.armonaitiene@ (the office's bulk emails of
// 2026-11-10, 15:41 — Dalius and Gordey alike). Ro-Ro: the dispatcher only.
const BULK_DISPATCH_RECIPIENTS = {
  roro: [TERMINAL_EMAILS.roro],
  kkt:  ['vidas@terminalas.lt', TERMINAL_EMAILS.kkt, 'vbs@terminalas.lt', 'gates@terminalas.lt'],
};

// Which terminal a truck loads at (operator, 2026-11-10): KKT for ULSAN's ammonium sulphate and
// for NPK 14-14-21 on any vessel; everything else Ro-Ro. KIPIS's storage place is not reliable
// for this (it lists the ULSAN AS lot as Ro-Ro). The rare exception is fixed by hand in the draft.
// NORDLAND's NPK 10-24-24 is KKT too (owner, 2026-11-16; the office's CMRs for it say Perkėlos g. 8).
const KKT_RULES = [
  { vessel: 'ULSAN', cargo: 'Amonio sulfatas' },
  { vessel: 'NORDLAND', cargo: '10-24-24' },
  { cargo: '14-14-21' },
];

function terminalFor({ vessel, cargo }) {
  const hit = KKT_RULES.some(r =>
    (!r.vessel || String(vessel || '').toUpperCase() === r.vessel) &&
    (String(cargo || '').includes(r.cargo) || sameCargo(cargo, r.cargo)));
  return hit ? 'kkt' : 'roro';
}

// Containers moved from Smeltė to the Ro-Ro terminal on a flatrack (owner, 2026-12-08), taken from
// the office's own emails of 2026-12-07: the customs post that confirms the loading PRKs, and the
// Ro-Ro people told which containers come on which truck.
const CUSTOMS_LUB0 = ['lub0@lrmuitine.lt'];
const CONTAINER_RORO = [TERMINAL_EMAILS.roro, 'lukas@terminalas.lt', 'tadas@terminalas.lt', 'vitalijus@terminalas.lt'];

module.exports = { TERMINAL_EMAILS, DISPATCH_RECIPIENTS, BULK_DISPATCH_RECIPIENTS, DISPATCH_CC, CUSTOMS_LUB0, CONTAINER_RORO, terminalFor };
