import { readSeries, type CellStatus, type ObservationCell, type Series } from "./effective.js";
import { ARCHIVE_LIMITS, type Archive } from "./intake.js";
import { assertWindow, type Window } from "./authority.js";
import type { PageRef } from "../wire/volume.js";

/**
 * Status of an aligned bucket. A bucket is only usable when every native cell
 * on that side is measured; otherwise the first offending condition is
 * reported, or "mixed" when several different conditions affect one bucket.
 */
export type BucketStatus = CellStatus | "mixed";

export interface AlignedRange {
  start: number;
  end: number;
}

/**
 * Re-checkable coverage explanation for one common range on one side. It
 * records the native granularity, how many native cells were aggregated, and
 * which volume versions, devices and pages supplied them, so a reviewer can
 * trace every published range back to original bytes.
 */
export interface RangeCoverage extends AlignedRange {
  interval: number;
  multiple: number;
  observations: number;
  versions: number[];
  devices: number[];
  volumes: { volume: number; version: number; digest: string }[];
  evidence: PageRef[];
}

/**
 * What one station actually contributed to the common segment. The native
 * interval is kept so a caller can tell a genuinely coarse observation from a
 * value that was fabricated by subdividing a coarse cell.
 */
export interface StationUsage {
  station: number;
  /** Native sampling interval declared by this station's winning plan. */
  interval: number;
  /** How many native cells one common bucket aggregates (common interval / interval). */
  multiple: number;
  revision: number;
  band: number;
  start: number;
  end: number;
  cells: number;
  measuredCells: number;
  /** Native cells that actually entered a comparable common bucket. */
  observations: number;
  coverage: "complete" | "partial" | "unmeasured";
  /** Native extent actually measured, independent of the common segment. */
  measuredRange: AlignedRange | null;
  measuredRanges: AlignedRange[];
  /** Verifiable common ranges this station contributed to. */
  ranges: AlignedRange[];
  /** Per-range coverage explanation, one entry per entry in `ranges`. */
  segments: RangeCoverage[];
  devices: number[];
  /** Volume format versions that supplied evidence used by this station. */
  versions: number[];
  volumes: { volume: number; version: number; digest: string }[];
  /** The winning plan page(s) that declare this native granularity. */
  planSources: PageRef[];
  evidence: PageRef[];
}

export interface StationComparison {
  comparable: true;
  status: "complete" | "partial" | "none";
  window: AlignedRange;
  /** Width of the common buckets, i.e. lcm(left interval, right interval). */
  interval: number;
  common: {
    interval: number;
    ranges: AlignedRange[];
  };
  left: StationUsage;
  right: StationUsage;
  readings: { tick: number; left: number; right: number; difference: number }[];
  unavailable: { tick: number; left: BucketStatus; right: BucketStatus }[];
}

export type StationComparisonResult =
  | StationComparison
  | {
      comparable: false;
      reason: "missing-plan" | "plan-conflict" | "off-grid" | "different-grid";
    };

function greatestCommonDivisor(a: number, b: number): number {
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

export function commonInterval(a: number, b: number): number {
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1) {
    throw new RangeError("intervals must be positive integers");
  }
  return a / greatestCommonDivisor(a, b) * b;
}

function pageKey(reference: PageRef): string {
  return reference.volume + ":" + reference.sequence;
}

function evidenceFor(series: Extract<Series, { status: "available" }>): PageRef[] {
  const refs = new Map<string, PageRef>();
  for (const ref of series.planSources) {
    refs.set(pageKey(ref), ref);
  }
  // Keep evidence for every native cell, including unavailable ones, so the
  // coverage explanation also lets a reviewer re-check why a bucket was
  // excluded (a missing sample, a conflicting reading or an authority break).
  for (const cell of series.cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      refs.set(pageKey(ref), ref);
    }
  }
  return Array.from(refs.values()).sort((a, b) => a.volume - b.volume || a.sequence - b.sequence);
}

/**
 * Collapse the native cells of one side into a single common bucket by sum.
 * This is deliberately one-directional: a coarse bucket is never expanded
 * into finer readings, because doing so would invent values that were never
 * observed.
 */
function summariseBucket(cells: ObservationCell[]): {
  available: boolean;
  status: BucketStatus;
  amount: number;
} {
  let amount = 0;
  const failures: CellStatus[] = [];
  for (const cell of cells) {
    if (cell.status === "measured" && cell.reading !== null) {
      amount += cell.reading;
      continue;
    }
    failures.push(cell.status === "measured" ? "explicit-missing" : cell.status);
  }
  if (failures.length === 0) {
    return { available: true, status: "measured", amount };
  }
  const distinct = new Set(failures);
  return {
    available: false,
    status: distinct.size === 1 ? failures[0] : "mixed",
    amount: 0,
  };
}

function contiguousRanges(ticks: readonly number[], interval: number): AlignedRange[] {
  const ranges: AlignedRange[] = [];
  for (const tick of ticks) {
    const last = ranges.at(-1);
    if (last && last.end === tick) {
      last.end = tick + interval;
    } else {
      ranges.push({ start: tick, end: tick + interval });
    }
  }
  return ranges;
}

function rangeEvidence(cells: readonly ObservationCell[]): PageRef[] {
  const refs = new Map<string, PageRef>();
  for (const cell of cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      refs.set(pageKey(ref), ref);
    }
  }
  return Array.from(refs.values()).sort((a, b) => a.volume - b.volume || a.sequence - b.sequence);
}

function stationUsage(
  archive: Archive,
  series: Extract<Series, { status: "available" }>,
  usedCells: readonly ObservationCell[],
  ranges: AlignedRange[],
  multiple: number,
): StationUsage {
  let measuredCells = 0;
  const measuredTicks: number[] = [];
  const devices = new Set<number>();
  for (const cell of series.cells) {
    if (cell.status === "measured" && cell.reading !== null) {
      measuredCells++;
      measuredTicks.push(cell.tick);
      if (cell.device !== null) {
        devices.add(cell.device);
      }
    }
  }
  const evidence = evidenceFor(series);
  const versions = new Set<number>();
  const volumes = new Map<number, { volume: number; version: number; digest: string }>();
  for (const ref of evidence) {
    const volume = archive.originals.get(ref.volume);
    if (volume) {
      versions.add(volume.version);
      volumes.set(volume.volume, { volume: volume.volume, version: volume.version, digest: volume.digest });
    }
  }
  const measuredRanges = contiguousRanges(measuredTicks, series.interval);

  const segments: RangeCoverage[] = ranges.map(range => {
    const cells = usedCells.filter(cell => cell.tick >= range.start && cell.tick < range.end);
    const refs = rangeEvidence(cells);
    const segmentDevices = new Set<number>();
    const segmentVersions = new Set<number>();
    const segmentVolumes = new Map<number, { volume: number; version: number; digest: string }>();
    for (const cell of cells) {
      if (cell.device !== null) {
        segmentDevices.add(cell.device);
      }
    }
    for (const ref of refs) {
      const volume = archive.originals.get(ref.volume);
      if (volume) {
        segmentVersions.add(volume.version);
        segmentVolumes.set(volume.volume,
          { volume: volume.volume, version: volume.version, digest: volume.digest });
      }
    }
    return {
      start: range.start,
      end: range.end,
      interval: series.interval,
      multiple,
      observations: cells.length,
      versions: Array.from(segmentVersions).sort((a, b) => a - b),
      devices: Array.from(segmentDevices).sort((a, b) => a - b),
      volumes: Array.from(segmentVolumes.values()).sort((a, b) => a.volume - b.volume),
      evidence: refs,
    };
  });

  return {
    station: series.window.station,
    interval: series.interval,
    multiple,
    revision: series.revision,
    band: series.band,
    start: series.window.start,
    end: series.window.end,
    cells: series.cells.length,
    measuredCells,
    observations: usedCells.length,
    coverage: measuredCells === series.cells.length
      ? "complete"
      : measuredCells === 0 ? "unmeasured" : "partial",
    measuredRange: measuredRanges.length
      ? { start: measuredRanges[0].start, end: measuredRanges[measuredRanges.length - 1].end }
      : null,
    measuredRanges,
    ranges,
    segments,
    planSources: series.planSources,
    devices: Array.from(devices).sort((a, b) => a - b),
    versions: Array.from(versions).sort((a, b) => a - b),
    volumes: Array.from(volumes.values()).sort((a, b) => a.volume - b.volume),
    evidence,
  };
}

/**
 * Compare two stations over one window even when their plans use different
 * sampling intervals. Both native series are aggregated to their least common
 * multiple. A bucket participates only when every native cell inside it on
 * both sides was actually measured, so a local gap or authority break makes
 * only the buckets containing it unavailable.
 */
export function compareStations(
  archive: Archive,
  first: Window,
  second: Window,
): StationComparisonResult {
  assertWindow(first);
  assertWindow(second);
  if (first.start !== second.start || first.end !== second.end || first.station === second.station) {
    throw new RangeError("compare two different stations over the same time window");
  }
  const left = readSeries(archive, first);
  if (left.status !== "available") {
    return { comparable: false, reason: left.status === "no-plan" ? "missing-plan" : left.status };
  }
  const right = readSeries(archive, second);
  if (right.status !== "available") {
    return { comparable: false, reason: right.status === "no-plan" ? "missing-plan" : right.status };
  }
  const interval = commonInterval(left.interval, right.interval);
  const span = first.end - first.start;
  const buckets = Math.floor(span / interval);
  if (buckets === 0) {
    return { comparable: false, reason: "different-grid" };
  }
  if (buckets > ARCHIVE_LIMITS.requestedCells) {
    return { comparable: false, reason: "different-grid" };
  }

  const leftWidth = interval / left.interval;
  const rightWidth = interval / right.interval;
  const readings: StationComparison["readings"] = [];
  const unavailable: StationComparison["unavailable"] = [];
  const usedLeft: ObservationCell[] = [];
  const usedRight: ObservationCell[] = [];
  const comparableTicks: number[] = [];

  for (let offset = 0; offset + interval <= span; offset += interval) {
    const tick = first.start + offset;
    const leftCells = left.cells.slice(offset / left.interval, offset / left.interval + leftWidth);
    const rightCells = right.cells.slice(offset / right.interval, offset / right.interval + rightWidth);
    const l = summariseBucket(leftCells);
    const r = summariseBucket(rightCells);
    if (l.available && r.available) {
      readings.push({ tick, left: l.amount, right: r.amount, difference: l.amount - r.amount });
      comparableTicks.push(tick);
      usedLeft.push(...leftCells);
      usedRight.push(...rightCells);
    } else {
      unavailable.push({ tick, left: l.status, right: r.status });
    }
  }

  const ranges = contiguousRanges(comparableTicks, interval);
  const leftUsage = stationUsage(archive, left, usedLeft, ranges, interval / left.interval);
  const rightUsage = stationUsage(archive, right, usedRight, ranges, interval / right.interval);
  return {
    comparable: true,
    status: readings.length === 0
      ? "none"
      : unavailable.length === 0 ? "complete" : "partial",
    window: { start: first.start, end: first.end },
    interval,
    common: { interval, ranges },
    left: leftUsage,
    right: rightUsage,
    readings,
    unavailable,
  };
}
