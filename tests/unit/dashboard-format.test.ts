import { describe, expect, it } from "vitest";
import { errorMessage, fmtUsd, metricLabel, traceLatencyMs } from "../../apps/dashboard/src/components/format";

describe("dashboard fmtUsd", () => {
  it("keeps sub-cent costs visible instead of rounding to $0.00", () => {
    expect(fmtUsd(0.00049)).toBe("$0.00049");
    expect(fmtUsd(0.003)).toBe("$0.00300");
    expect(fmtUsd(0.000001)).toBe("<$0.00001");
  });
  it("uses 4 decimals from one cent up and '-' for empty/zero", () => {
    expect(fmtUsd(1.23456)).toBe("$1.2346");
    expect(fmtUsd(0)).toBe("-");
    expect(fmtUsd(null)).toBe("-");
    expect(fmtUsd(undefined)).toBe("-");
    expect(fmtUsd(Number.NaN)).toBe("-");
  });
});

describe("dashboard metricLabel", () => {
  it("turns metrics query keys into readable headers", () => {
    expect(metricLabel("count_count")).toBe("Count");
    expect(metricLabel("sum_totalCost")).toBe("Sum total cost");
    expect(metricLabel("p95_latency")).toBe("P95 latency");
    expect(metricLabel("count_countScores")).toBe("Count of count scores");
    expect(metricLabel("time_dimension")).toBe("Time");
  });
});

describe("dashboard traceLatencyMs", () => {
  it("matches the trace list: last end minus first start", () => {
    expect(traceLatencyMs([
      { startTime: "2026-12-07T00:00:00.000Z", endTime: "2026-12-07T00:00:01.000Z" },
      { startTime: "2026-12-07T00:00:00.500Z", endTime: "2026-12-07T00:00:02.500Z" },
      { startTime: "2026-12-07T00:00:06.000Z", endTime: null },
    ])).toBe(2500);
  });
  it("is null when no observation has ended or there are none", () => {
    expect(traceLatencyMs([{ startTime: "2026-12-07T00:00:00.000Z", endTime: null }])).toBeNull();
    expect(traceLatencyMs([])).toBeNull();
  });
});

describe("dashboard errorMessage", () => {
  it("does not double the Error: prefix", () => {
    expect(errorMessage(new Error("API error: 404"))).toBe("API error: 404");
    expect(errorMessage("boom")).toBe("boom");
  });
});
