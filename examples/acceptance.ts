import assert from "node:assert/strict";
import { compareStations } from "../src/observations/stations.js";
import { collect } from "../src/observations/intake.js";
import { checkCoverage } from "../src/observations/coverage.js";
import { releaseWindow, verifyReceipt } from "../src/release/receipt.js";
import { decodeVolume, encodeVolume } from "../src/wire/volume.js";

const window = { station: 12, start: 100, end: 140 };
const plan = { kind: "plan", ...window, interval: 10, revision: 1, band: 17 } as const;
const left = encodeVolume(2, 1, [
  plan,
  { kind: "grant", station: 12, device: 9, start: 100, end: 120, grant: 1 },
  { kind: "samples", station: 12, device: 9, grant: 1, start: 100, interval: 10, readings: [0, 3] },
]);
const right = encodeVolume(3, 2, [
  { kind: "grant", station: 12, device: 5, start: 120, end: 140, grant: 2 },
  { kind: "samples", station: 12, device: 5, grant: 2, start: 120, interval: 10, readings: [8] },
  { kind: "samples", station: 12, device: 5, grant: 2, start: 130, interval: 10, readings: [6] },
]);
const last = decodeVolume(right).pages[2];
const broken = Buffer.from(right);
broken[last.offset] ^= 1;
const coverage = checkCoverage(collect([left, broken]), window);
assert.equal(coverage.status, "partial");
assert.equal(coverage.intervals[0].end, 130);
assert.equal(coverage.gaps[0].reason, "no-sample");
const issued = releaseWindow(collect([left, right]), window);
assert.equal(issued.published, true);
assert.equal(issued.receipt.total, 17);
assert.deepEqual(verifyReceipt(collect([right, left]), issued.receipt), { verified: true });
assert.deepEqual(verifyReceipt(collect([broken, left]), issued.receipt), {
  verified: false, reason: "originals-changed",
});

// Cross-granularity acceptance material: a fine station with a zero reading
// and a corrupted last cell, plus a coarse station whose plan interval is 20.
// Only the fully aligned 100-120 bucket may be compared; the damaged fine
// bucket at 120-140 must not erase the earlier result.
const fine = encodeVolume(10, 1, [
  { kind: "plan", station: 12, start: 100, end: 140, interval: 10, revision: 1, band: 17 },
  { kind: "grant", station: 12, device: 9, start: 100, end: 140, grant: 1 },
  { kind: "samples", station: 12, device: 9, grant: 1, start: 100, interval: 10, readings: [0, 4] },
  { kind: "samples", station: 12, device: 9, grant: 1, start: 120, interval: 10, readings: [2, 1] },
]);
const coarsePlan = { kind: "plan", station: 13, start: 100, end: 140, interval: 20, revision: 1, band: 17 } as const;
const coarse = encodeVolume(11, 2, [
  coarsePlan,
  { kind: "grant", station: 13, device: 7, start: 100, end: 120, grant: 3 },
  { kind: "grant", station: 13, device: 8, start: 120, end: 140, grant: 4 },
  { kind: "samples", station: 13, device: 7, grant: 3, start: 100, interval: 20, readings: [5] },
  { kind: "samples", station: 13, device: 8, grant: 4, start: 120, interval: 20, readings: [null] },
]);
const damagedFine = decodeVolume(fine);
const lastFine = damagedFine.pages[3];
const fineBytes = Buffer.from(fine);
fineBytes[lastFine.offset] ^= 1;
const archive = collect([coarse, fineBytes]);
const comparison = compareStations(archive, { station: 12, start: 100, end: 140 },
  { station: 13, start: 100, end: 140 });
assert.equal(comparison.comparable, true);
if (comparison.comparable) {
  assert.equal(comparison.interval, 20);
  assert.equal(comparison.status, "partial");
  assert.deepEqual(comparison.common.ranges, [{ start: 100, end: 120 }]);
  assert.deepEqual(comparison.readings, [{ tick: 100, left: 4, right: 5, difference: -1 }]);
  assert.deepEqual(comparison.left.interval, 10);
  assert.equal(comparison.left.multiple, 2);
  assert.equal(comparison.left.observations, 2);
  assert.deepEqual(comparison.right.interval, 20);
  assert.equal(comparison.right.multiple, 1);
  assert.equal(comparison.right.observations, 1);
  assert.deepEqual(comparison.left.devices, [9]);
  assert.deepEqual(comparison.right.devices, [7]);
  const reversed = compareStations(collect([fineBytes, coarse]), { station: 12, start: 100, end: 140 },
    { station: 13, start: 100, end: 140 });
  assert.deepEqual(reversed, comparison);
}
console.log(JSON.stringify({ partial: coverage, comparison, receipt: issued.receipt }, null, 2));