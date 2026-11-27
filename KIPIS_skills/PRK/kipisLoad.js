const { getPage }         = require('../../src/core/browser');
const { navigateToCargo, prepareFiling } = require('./navigateToCargo');
const { withAutomation }  = require('../safePage');

const KIPIS_URL = 'https://kipis.lt';

async function run(data) {
  const plate = data.plate || data.value;
  const order = data.order || null;   // the order-store record being filed (A6: picks its own Excel row)
  const t0 = Date.now();   // S50: step timings in the log, from here

  // The order's data, checked before KIPIS is touched (S71): the Excel row (throws if not found or
  // ambiguous), the weights and the order's source. A data problem stops here.
  console.log(`kipisLoad: looking up plate "${plate}" in orders Excel...`);
  const prepared = await prepareFiling(plate, order);
  if (prepared.blocked) return { submitted: false, check: null, fieldCheck: null, blocked: prepared.blocked, needsLotOwners: !!prepared.needsLotOwners };

  console.log(`kipisLoad: running PRK for plate: ${plate}`);

  const page = getPage();

  // Navigate to KIPIS home to ensure clean state
  await page.goto(KIPIS_URL);
  await page.waitForLoadState('networkidle');

  // Validate session is still active
  const hasSekimas = await page.getByText('Sekimas', { exact: true }).first().isVisible().catch(() => false);
  if (!hasSekimas) throw new Error('Session expired. Please reopen KIPIS.');
  console.log(`  [timing] KIPIS home loaded: ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // Pateikti guard armed for the whole run (armed after the home page loads: the flag is per origin).
  const result = await withAutomation(page, () => navigateToCargo(page, { plate, order, t0, prepared }));

  console.log(`kipisLoad: workflow complete. [timing] total ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return result || { submitted: false };
}

module.exports = { run };
