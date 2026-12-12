import assert from "node:assert/strict";
import test from "node:test";
import { choosePlan, describeHandoffs } from "../src/observations/authority.js";
import { checkCoverage, compareCoverage } from "../src/observations/coverage.js";
import { readSeries } from "../src/observations/effective.js";
import { collect } from "../src/observations/intake.js";
import { compareStations, commonInterval } from "../src/observations/stations.js";
import { locateOrigins } from "../src/release/provenance.js";
import { encodeVolume } from "../src/wire/volume.js";
import { complete, correction, grant, plan, samples, window } from "./fixtures.js";

test("coverage splits runs at missing and absent samples while preserving zero", () => {
  const a = encodeVolume(1, 1, [grant(), plan(), samples([0, null, 13])]);
  const archive = collect([a]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => cell.status), ["measured", "explicit-missing", "measured", "no-sample"]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.equal(report.total, null);
  assert.equal(report.bandReached, null);
  assert.equal(report.measuredCells, 2);
  assert.deepEqual(report.intervals.map(item => [item.start, item.end, item.amount]), [[120, 130, 0], [140, 150, 13]]);
  assert.deepEqual(report.gaps.map(item => [item.start, item.end, item.reason]),
    [[130, 140, "explicit-missing"], [150, 160, "no-sample"]]);
});

test("the highest covering plan wins, and an off-grid request does not silently use an older plan", () => {
  const a = encodeVolume(1, 1, [plan({ revision: 1, interval: 5 }), plan()]);
  const collection = collect([a]);
  assert.equal(choosePlan(collection, { ...window, start: 125 }).status, "off-grid");
  const selected = choosePlan(collection, window);
  assert.equal(selected.status, "available");
  assert.equal(selected.plan.plan.interval, 10);
  assert.equal(selected.plan.plan.revision, 2);
  assert.deepEqual(selected.plan.evidence.map(ref => ref.sequence), [2]);
  assert.equal(choosePlan(collection, { ...window, end: 165 }).status, "no-plan");
});

test("same plan revision with differing band prevents release independent of file order", () => {
  const a = encodeVolume(1, 1, [plan(), grant(), samples()]);
  const b = encodeVolume(2, 1, [plan({ band: 24 })]);
  for (const collected of [collect([a, b]), collect([b, a])]) {
    const coverage = checkCoverage(collected, window);
    assert.equal(coverage.status, "plan-conflict");
    assert.deepEqual(coverage.evidence.map(ref => ref.volume), [1, 2]);
  }
});

test("exclusive handoff uses new device at the exact boundary", () => {
  const bytes = encodeVolume(1, 2, [
    plan(), grant({ end: 140 }), grant({ device: 42, grant: 5, start: 140 }),
    samples([8, 7, 89, 89]),
    samples([78, 78, 4, 6], { device: 42, grant: 5 }),
  ]);
  const archive = collect([bytes]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "complete");
  assert.equal(report.total, 25);
  assert.equal(report.bandReached, true);
  assert.deepEqual(report.intervals[0].devices, [21, 42]);
  assert.equal(report.intervals[0].firstPeakAt, 120);
  assert.deepEqual(describeHandoffs(archive, window), [
    { start: 120, end: 140, authority: "authorised", devices: [21] },
    { start: 140, end: 160, authority: "authorised", devices: [42] },
  ]);
});

test("overlapping authority invalidates even equal measurements in the overlap", () => {
  const bytes = encodeVolume(1, 1, [
    plan(), grant({ end: 150 }), grant({ device: 22, grant: 2, start: 130 }),
    samples([1, 7, 7, 1]),
    samples([1, 7, 7, 1], { device: 22, grant: 2 }),
  ]);
  const archive = collect([bytes]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.deepEqual(report.gaps, [{ start: 130, end: 150, count: 2, reason: "handoff-conflict" }]);
  assert.deepEqual(report.intervals.map(i => [i.start, i.end, i.devices]), [[120, 130, [21]], [150, 160, [22]]]);
  assert.equal(describeHandoffs(archive, window)[1].authority, "handoff-conflict");
});

test("unchanged copies of a grant are allowed and retain their own provenance", () => {
  const two = encodeVolume(200, 1, [grant()]);
  const archive = collect([two, complete()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells[0].sources.map(ref => [ref.volume, ref.sequence]), [[100, 2], [200, 1], [100, 3]]);
  assert.equal(series.cells[0].reading, 0);
  assert.equal(series.cells[1].reading, 3);
});

test("amendment order follows approval rather than arrival, with duplicate evidence retained", () => {
  const amended = encodeVolume(2, 2, [
    correction({ approval: 7, before: null, after: 9 }),
    correction({ approval: 5, before: 3, after: null }),
    correction({ approval: 5, before: 3, after: null }),
  ]);
  const archive = collect([amended, complete()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.equal(series.cells[1].reading, 9);
  assert.deepEqual(series.cells[1].amendments.map(ref => ref.sequence), [2, 3, 1]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "complete");
  assert.equal(report.total, 24);
  assert.equal(report.bandReached, false);
});

test("conflicting approvals are visible and cannot be promoted by a later amendment", () => {
  const amend = encodeVolume(2, 2, [
    correction({ after: 14 }),
    correction({ after: 15 }),
    correction({ approval: 3, before: 3, after: 99 }),
  ]);
  const archive = collect([complete(), amend]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  const cell = series.cells[1];
  assert.equal(cell.status, "correction-conflict");
  assert.deepEqual(cell.amendments.map(ref => ref.sequence), [1, 2]);
  assert.equal(cell.reading, null);
  assert.equal(series.cells[2].reading, 5);
});

test("remarks from unauthorised owner cannot fill a gap or change a reading", () => {
  const unapproved = encodeVolume(14, 2, [
    correction({ device: 22, grant: 5, before: null, after: 17, tick: 150 }),
    correction({ grant: 4, before: 0, after: 17, tick: 120 }),
    samples([5, 15, 5, 5], { grant: 4 }),
  ]);
  const original = encodeVolume(1, 1, [plan(), grant(), samples([0, 3, 5])]);
  const series = readSeries(collect([original, unapproved]), window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => [cell.status, cell.reading, cell.amendments.length]), [
    ["measured", 0, 0], ["measured", 3, 0], ["measured", 5, 0], ["no-sample", null, 0],
  ]);
});

test("a reading conflict stays visible even when an amendment matches one proposed value", () => {
  const conflicting = encodeVolume(2, 2, [samples([1, 3, 5, 10]), correction({ tick: 120, before: 0, after: 1 })]);
  const result = readSeries(collect([complete(), conflicting]), window);
  assert.equal(result.status, "available");
  assert.equal(result.cells[0].status, "reading-conflict");
  assert.equal(result.cells[0].sources.length, 3);
  assert.equal(result.cells[0].amendments.length, 0);
});

test("coverage comparison requires complete results for both same-grid archives", () => {
  const baseline = collect([complete()]);
  const replacement = collect([encodeVolume(200, 1, [plan(), grant(), samples([2, 2, 5, 10])])]);
  const incomplete = collect([encodeVolume(201, 1, [plan(), grant(), samples([2, null, 5, 10])])]);
  assert.deepEqual(compareCoverage(baseline, replacement, window), {
    comparable: true, difference: 1, left: "complete", right: "complete",
    changes: [{ tick: 120, left: 0, right: 2, difference: 2 }, { tick: 130, left: 3, right: 2, difference: -1 }],
  });
  assert.deepEqual(compareCoverage(baseline, incomplete, window), {
    comparable: false, difference: null, left: "complete", right: "partial", changes: [],
  });
});

test("cross-station comparison preserves unmatched cell reasons at the shared tick", () => {
  const other = encodeVolume(200, 2, [
    plan({ station: 30 }), grant({ station: 30 }), samples([null, 3, 4, 9], { station: 30 }),
  ]);
  const archive = collect([other, complete()]);
  const result = compareStations(archive, window, { ...window, station: 30 });
  assert.equal(result.comparable, true);
  if (!result.comparable) return;
  assert.equal(result.interval, 10);
  assert.deepEqual(result.unavailable, [{ tick: 120, left: "measured", right: "explicit-missing" }]);
  assert.deepEqual(result.readings.map(row => row.difference), [0, 1, 1]);
  assert.deepEqual(result.common.ranges, [{ start: 130, end: 160 }]);
  assert.equal(result.left.interval, 10);
  assert.equal(result.right.interval, 10);
  assert.equal(result.left.observations, 3);
  assert.equal(result.right.observations, 3);
  assert.equal(result.right.coverage, "partial");
  assert.deepEqual(result.right.measuredRanges, [{ start: 130, end: 160 }]);
  assert.throws(() => compareStations(archive, window, window), /different stations/);
  assert.deepEqual(compareStations(archive, window, { ...window, station: 44 }),
    { comparable: false, reason: "missing-plan" });
});

test("window budgets cover large input with small archive metadata", () => {
  const long = { station: 17, start: 0, end: 1441 };
  const archive = collect([encodeVolume(100, 1, [plan({ start: 0, end: 1441, interval: 1 })])]);
  assert.throws(() => readSeries(archive, long), /window exceeds/);
  assert.throws(() => readSeries(archive, { ...long, end: 1.5 }), /invalid observation window/);
});

test("a misphased run contributes neither zeros nor measurements from nearby ticks", () => {
  const mixed = encodeVolume(7, 1, [
    plan(), grant(), samples([6, 9], { start: 125 }), samples([22, 44, 88], { interval: 5 }),
    samples([0, 3], { start: 140 }),
  ]);
  const archive = collect([mixed]);
  const result = readSeries(archive, window);
  assert.equal(result.status, "available");
  assert.deepEqual(result.cells.map(cell => cell.reading), [null, null, 0, 3]);
  const report = checkCoverage(archive, window);
  assert.equal(report.status, "partial");
  assert.deepEqual(report.gaps, [{ start: 120, end: 140, count: 2, reason: "no-sample" }]);
  assert.equal(report.intervals[0].amount, 3);
});

test("handoff gaps remain distinct from intervals with authorised but absent devices", () => {
  const partial = encodeVolume(14, 1, [
    plan(), grant({ start: 120, end: 130 }), grant({ device: 49, grant: 2, start: 150 }),
    samples([0]),
  ]);
  const archive = collect([partial]);
  assert.deepEqual(describeHandoffs(archive, window), [
    { start: 120, end: 130, authority: "authorised", devices: [21] },
    { start: 130, end: 150, authority: "no-device", devices: [] },
    { start: 150, end: 160, authority: "authorised", devices: [49] },
  ]);
  const coverage = checkCoverage(archive, window);
  assert.equal(coverage.status, "partial");
  assert.deepEqual(coverage.gaps, [
    { start: 130, end: 150, count: 2, reason: "no-device" },
    { start: 150, end: 160, count: 1, reason: "no-sample" },
  ]);
});

test("different plan grids are compared at their least common multiple, never by copying coarse values", () => {
  const wide = encodeVolume(41, 2, [
    plan({ station: 35, interval: 20 }), grant({ station: 35 }), samples([10, 5], { station: 35, interval: 20 }),
  ]);
  const archive = collect([complete(), wide]);
  const other = { ...window, station: 35 };
  assert.equal(checkCoverage(archive, other).status, "complete");
  assert.equal(checkCoverage(archive, window).status, "complete");
  const result = compareStations(archive, window, other);
  assert.equal(result.comparable, true);
  if (!result.comparable) return;
  assert.equal(result.interval, 20);
  assert.equal(result.left.interval, 10);
  assert.equal(result.right.interval, 20);
  assert.equal(result.left.multiple, 2);
  assert.equal(result.right.multiple, 1);
  assert.deepEqual(result.readings, [
    { tick: 120, left: 3, right: 10, difference: -7 },
    { tick: 140, left: 15, right: 5, difference: 10 },
  ]);
  // The fine station contributes 4 native cells; the coarse station only 2.
  // A coarse value is never duplicated into fine slots.
  assert.equal(result.left.observations, 4);
  assert.equal(result.right.observations, 2);
  assert.deepEqual(result.common.ranges, [{ start: 120, end: 160 }]);
});

test("alignment helpers reject impossible grids while each side keeps its own cell budget", () => {
  assert.equal(commonInterval(10, 15), 30);
  assert.equal(commonInterval(15, 10), 30);
  assert.equal(commonInterval(10, 10), 10);
  assert.throws(() => commonInterval(0, 10), /positive/);
  assert.throws(() => commonInterval(2.5, 10), /positive/);
  const broad = encodeVolume(44, 2, [
    plan({ station: 17, start: 0, end: 14420, interval: 10 }),
    grant({ start: 0, end: 14420 }), samples([0], { start: 0 }),
    plan({ station: 35, start: 0, end: 14420, interval: 20 }),
    grant({ station: 35, start: 0, end: 14420 }), samples([0], { station: 35, start: 0, interval: 20 }),
  ]);
  // 125 is not a multiple of either plan's grid, so no native cell exists
  // there and the comparison refuses to guess one.
  assert.deepEqual(compareStations(collect([broad]), { station: 17, start: 125, end: 165 },
    { station: 35, start: 125, end: 165 }), { comparable: false, reason: "off-grid" });
  // Each side is capped independently at 1,440 native cells, before alignment.
  assert.throws(() => compareStations(collect([broad]), { station: 17, start: 0, end: 14420 },
    { station: 35, start: 0, end: 14420 }), /window exceeds/);
});

test("input order cannot change published station comparison order or results", () => {
  const coarse = encodeVolume(50, 2, [
    plan({ station: 17, interval: 20, band: 100 }), grant(),
    samples([0, 4], { interval: 20 }),
  ]);
  const fine = encodeVolume(51, 1, [
    plan({ station: 31, interval: 10, band: 100 }),
    grant({ station: 31 }), samples([0, 2, 3, 1], { station: 31 }),
  ]);
  const windows = [{ station: 17, start: 120, end: 160 }, { station: 31, start: 120, end: 160 }] as const;
  const expected = compareStations(collect([coarse, fine]), windows[0], windows[1]);
  assert.deepEqual(compareStations(collect([fine, coarse]), windows[0], windows[1]), expected);
  assert.deepEqual(compareStations(collect([fine, coarse]), windows[1], windows[0]),
    compareStations(collect([coarse, fine]), windows[1], windows[0]));
  // Within a side, reversing the two stations' arguments is not a permutation
  // of the comparison; the left/right roles are part of the request.
  const reversed = compareStations(collect([coarse, fine]), windows[1], windows[0]);
  assert.equal(reversed.comparable, true);
  if (reversed.comparable) {
    assert.deepEqual(reversed.readings.map(row => row.tick), expected.comparable ? expected.readings.map(row => row.tick) : []);
  }
});

test("different granularities keep unaffected segments comparable across a handoff, a gap and zeros", () => {
  // Station 17 samples every 20 ticks; station 31 every 10. The coarse side is
  // never subdivided, so only whole 20-tick blocks can be compared. A handoff
  // at 160 changes the coarse device, and one explicit fine gap at 160 must
  // only remove the block that contains it. Zero is a real measurement.
  const coarse = encodeVolume(50, 2, [
    plan({ station: 17, interval: 20, start: 120, end: 200, band: 100 }),
    grant({ start: 120, end: 160 }),
    grant({ device: 42, grant: 5, start: 160, end: 200 }),
    samples([0, 4], { interval: 20 }),
    samples([3, 0], { device: 42, grant: 5, start: 160, interval: 20 }),
  ]);
  const fine = encodeVolume(51, 1, [
    plan({ station: 31, interval: 10, start: 120, end: 200, band: 100 }),
    grant({ station: 31, start: 120, end: 200 }),
    samples([0, 2, 3, 1, null, 3, 5, 0], { station: 31 }),
  ]);
  const archive = collect([fine, coarse]);
  const result = compareStations(archive, { station: 17, start: 120, end: 200 },
    { station: 31, start: 120, end: 200 });
  assert.equal(result.comparable, true);
  if (!result.comparable) return;
  assert.equal(result.interval, 20);
  assert.deepEqual(result.readings, [
    { tick: 120, left: 0, right: 2, difference: -2 },
    { tick: 140, left: 4, right: 4, difference: 0 },
    { tick: 180, left: 0, right: 5, difference: -5 },
  ]);
  // The explicit fine gap at 160 removes only the 160-180 block.
  assert.deepEqual(result.unavailable, [
    { tick: 160, left: "measured", right: "explicit-missing" },
  ]);
  assert.deepEqual(result.common.ranges, [{ start: 120, end: 160 }, { start: 180, end: 200 }]);
  assert.deepEqual(result.left.ranges, result.common.ranges);
  assert.deepEqual(result.right.ranges, result.common.ranges);
  // Each side reports the native granularity it actually queried.
  assert.equal(result.left.interval, 20);
  assert.equal(result.left.multiple, 1);
  assert.equal(result.right.interval, 10);
  assert.equal(result.right.multiple, 2);
  // Native observations that entered the comparison, not padded bucket counts.
  assert.equal(result.left.observations, 3);
  assert.equal(result.right.observations, 6);
  assert.equal(result.left.coverage, "complete");
  assert.equal(result.right.coverage, "partial");
  assert.deepEqual(result.left.measuredRanges, [{ start: 120, end: 200 }]);
  assert.deepEqual(result.right.measuredRanges, [{ start: 120, end: 160 }, { start: 170, end: 200 }]);
  assert.deepEqual(result.left.devices, [21, 42]);
  assert.deepEqual(result.right.devices, [21]);
  assert.deepEqual(result.left.versions, [2]);
  assert.deepEqual(result.right.versions, [1]);
  // Every page a side relied on resolves back to the original bytes, so the
  // coverage explanation (native interval, ranges, versions) is auditable.
  for (const ref of [...result.left.evidence, ...result.right.evidence,
    ...result.left.planSources, ...result.right.planSources]) {
    assert.equal(locateOrigins(archive, [ref])[0].status, "found");
  }
  assert.deepEqual(result.left.volumes.map(item => [item.volume, item.version]), [[50, 2]]);
  assert.deepEqual(result.right.volumes.map(item => [item.volume, item.version]), [[51, 1]]);
  // Each published range carries its own reviewable coverage explanation.
  assert.deepEqual(result.left.segments.map(segment => [
    segment.start, segment.end, segment.interval, segment.multiple, segment.observations,
  ]), [[120, 160, 20, 1, 2], [180, 200, 20, 1, 1]]);
  assert.deepEqual(result.right.segments.map(segment => [
    segment.start, segment.end, segment.interval, segment.multiple, segment.observations,
  ]), [[120, 160, 10, 2, 4], [180, 200, 10, 2, 2]]);
  assert.deepEqual(result.left.segments.map(segment => segment.devices), [[21], [42]]);
  assert.deepEqual(result.right.segments.map(segment => segment.devices), [[21], [21]]);
  assert.deepEqual(result.left.segments.map(segment => segment.versions), [[2], [2]]);
  assert.deepEqual(result.right.segments.map(segment => segment.versions), [[1], [1]]);
});

test("one bucket with several distinct gaps on the same side reports a mixed cause", () => {
  const coarse = encodeVolume(70, 2, [
    plan({ station: 17, interval: 20, start: 120, end: 160, band: 100 }),
    grant({ start: 120, end: 160 }),
    samples([1, 2], { interval: 20 }),
  ]);
  const fine = encodeVolume(71, 1, [
    plan({ station: 31, interval: 10, start: 120, end: 160, band: 100 }),
    // Authority stops at 140 and resumes at 150, and the resumed device never
    // delivered a sample at 150. The 140-160 bucket therefore contains both
    // "no-device" and "no-sample" on the same side.
    grant({ station: 31, start: 120, end: 140 }),
    grant({ station: 31, device: 43, grant: 2, start: 150, end: 160 }),
    samples([1, 2], { station: 31 }),
  ]);
  const result = compareStations(collect([coarse, fine]),
    { station: 17, start: 120, end: 160 }, { station: 31, start: 120, end: 160 });
  assert.equal(result.comparable, true);
  if (!result.comparable) return;
  assert.deepEqual(result.readings, [{ tick: 120, left: 1, right: 3, difference: -2 }]);
  assert.deepEqual(result.unavailable, [
    { tick: 140, left: "measured", right: "mixed" },
  ]);
  assert.deepEqual(result.common.ranges, [{ start: 120, end: 140 }]);
  assert.equal(result.status, "partial");
});

test("a version-one volume without corrections is reported at its own granularity and never split", () => {
  const old = encodeVolume(60, 1, [
    plan({ station: 31, interval: 20, start: 120, end: 160, band: 100 }),
    grant({ station: 31, start: 120, end: 160 }),
    samples([3, 5], { station: 31, interval: 20 }),
  ]);
  const fine = encodeVolume(61, 2, [
    plan({ station: 17, interval: 10, start: 120, end: 160, band: 100 }),
    grant({ start: 120, end: 160 }),
    samples([1, 2, 2, 3]),
  ]);
  const archive = collect([old, fine]);
  const result = compareStations(archive, { station: 17, start: 120, end: 160 },
    { station: 31, start: 120, end: 160 });
  assert.equal(result.comparable, true);
  if (!result.comparable) return;
  // The old coarse station contributes two observations, not four.
  assert.equal(result.right.interval, 20);
  assert.equal(result.right.multiple, 1);
  assert.equal(result.right.cells, 2);
  assert.equal(result.right.observations, 2);
  assert.deepEqual(result.right.versions, [1]);
  assert.deepEqual(result.right.volumes.map(item => item.volume), [60]);
  assert.deepEqual(result.right.planSources.map(ref => [ref.volume, ref.sequence]), [[60, 1]]);
  assert.deepEqual(result.readings, [
    { tick: 120, left: 3, right: 3, difference: 0 },
    { tick: 140, left: 5, right: 5, difference: 0 },
  ]);
});
