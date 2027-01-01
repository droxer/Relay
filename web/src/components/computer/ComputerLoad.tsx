import { useEffect, useId, useState } from "react";
import type { TFunction } from "i18next";
import { LOAD_TTL_MS, needsLoadUpgrade, type LiveLoad } from "../../hooks/useComputerLoads";

type LoadTone = "normal" | "warn" | "err";

const ELEVATED_THRESHOLD = 75;
const CRITICAL_THRESHOLD = 90;

function loadTone(percent: number): LoadTone {
  if (percent >= CRITICAL_THRESHOLD) return "err";
  if (percent >= ELEVATED_THRESHOLD) return "warn";
  return "normal";
}

function worstTone(a: LoadTone, b: LoadTone): LoadTone {
  if (a === "err" || b === "err") return "err";
  if (a === "warn" || b === "warn") return "warn";
  return "normal";
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function formatGb(bytes: number): number {
  return Number((bytes / 2 ** 30).toFixed(1));
}

function Sparkline({ values, tone }: { values: readonly number[]; tone: LoadTone }) {
  const gradientId = useId().replace(/:/g, "");
  const width = 88;
  const height = 28;
  const pad = 2;

  if (values.length < 2) {
    return (
      <svg className="computer-load-spark" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line x1="0" y1={height - 0.5} x2={width} y2={height - 0.5} className="computer-load-spark-base" />
      </svg>
    );
  }

  const step = width / (values.length - 1);
  const points = values.map((value, index) => [
    index * step,
    height - pad - (clampPercent(value) / 100) * (height - pad * 2),
  ] as const);
  const line = points.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${line} L${width},${height} L0,${height} Z`;
  const [lastX, lastY] = points[points.length - 1]!;

  return (
    <svg className="computer-load-spark" viewBox={`0 0 ${width} ${height}`} data-tone={tone} aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <line x1="0" y1={height - 0.5} x2={width} y2={height - 0.5} className="computer-load-spark-base" />
      <path d={area} fill={`url(#${gradientId})`} />
      <path d={line} className="computer-load-spark-line" />
      <circle cx={lastX.toFixed(1)} cy={lastY.toFixed(1)} r="1.75" fill="currentColor" />
    </svg>
  );
}

function Metric({
  label,
  percent,
  history,
  detail,
  secondary,
  tone = loadTone(percent),
}: {
  label: string;
  percent: number;
  history: readonly number[];
  detail: string;
  secondary?: string;
  tone?: LoadTone;
}) {
  const clamped = clampPercent(percent);
  const rounded = Math.round(clamped);

  return (
    <div className="computer-load-metric">
      <div className="computer-load-metric-top">
        <div className="grid min-w-0 gap-(--sp-0-5)">
          <span className="micro-label">{label}</span>
          <strong className="computer-load-value tnum" data-tone={tone}>{rounded}%</strong>
        </div>
        <Sparkline values={history} tone={tone} />
      </div>
      <div
        className="computer-load-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={rounded}
        aria-valuetext={`${rounded}% · ${detail}`}
      >
        <div className="computer-load-fill" data-tone={tone} style={{ width: `${clamped}%` }} />
        <span className="computer-load-tick" style={{ left: `${ELEVATED_THRESHOLD}%` }} aria-hidden="true" />
        <span className="computer-load-tick" style={{ left: `${CRITICAL_THRESHOLD}%` }} aria-hidden="true" />
      </div>
      <div className="computer-load-foot">
        <span className="muted-meta">{detail}</span>
        {secondary ? <span className="muted-meta tnum">{secondary}</span> : null}
      </div>
    </div>
  );
}

function WaitingMetric({ label, detail }: { label: string; detail: string }) {
  return (
    <div className="computer-load-metric" aria-hidden="true">
      <div className="grid min-w-0 gap-(--sp-0-5)">
        <span className="micro-label">{label}</span>
        <span className="computer-load-skel-value" />
      </div>
      <div className="computer-load-skel-bar" />
      <div className="computer-load-foot">
        <span className="muted-meta">{detail}</span>
      </div>
    </div>
  );
}

export function ComputerLoadSection({ load, online, version, t }: {
  load?: LiveLoad | null; online: boolean; version?: string; t: TFunction;
}) {
  const [now, setNow] = useState(Date.now);
  const updated = load?.updated;
  useEffect(() => {
    if (updated === undefined) return;
    let timer: number;
    function tick() {
      const time = Date.now();
      setNow(time);
      const remaining = LOAD_TTL_MS - (time - updated!);
      if (remaining > 0) timer = window.setTimeout(tick, Math.min(1000, remaining));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [updated]);

  const age = updated === undefined ? 0 : Math.max(0, now - updated);
  const sample = online && age < LOAD_TTL_MS && load?.sample;
  const legacy = needsLoadUpgrade(version);
  const waiting = online && !legacy && load === undefined && !sample;

  const memPercent = sample ? (100 * sample.usedBytes) / sample.totalBytes : 0;
  const memoryTone = sample && sample.memoryPressure !== undefined
    ? (sample.memoryPressure ? "warn" : "normal")
    : loadTone(memPercent);
  const overallTone = sample
    ? worstTone(loadTone(sample.cpuPercent), memoryTone)
    : "idle";

  const history = sample ? (load.history ?? [{
    cpuPercent: sample.cpuPercent,
    memPercent,
    at: load.updated,
  }]) : [];
  const cpuSeries = history.map((point) => point.cpuPercent);
  const memSeries = history.map((point) => point.memPercent);
  const cpuPeak = cpuSeries.length >= 2 ? Math.round(Math.max(...cpuSeries)) : undefined;

  const statusText = sample
    ? (age < 1000 ? t("computer.load_now") : t("computer.load_updated", { seconds: Math.floor(age / 1000) }))
    : waiting
      ? t("computer.load_waiting")
      : !online
        ? t("computer.load_offline")
        : null;

  return (
    <section className="computer-card-section computer-load" aria-label={t("computer.live_load")}>
      <div className="computer-load-head">
        <h3 className="computer-card-section-title computer-load-title">
          <span className="computer-load-pip" data-tone={overallTone} aria-hidden="true" />
          {t("computer.live_load")}
        </h3>
        {statusText ? <span className="muted-meta tnum">{statusText}</span> : null}
      </div>

      {sample ? (
        <div className="computer-load-metrics">
          <Metric
            label="CPU"
            percent={sample.cpuPercent}
            history={cpuSeries}
            detail={t("computer.load_host")}
            secondary={cpuPeak !== undefined ? t("computer.load_peak", { percent: cpuPeak }) : undefined}
          />
          <Metric
            label={t("computer.load_memory")}
            percent={memPercent}
            tone={memoryTone}
            history={memSeries}
            detail={t("computer.load_used", { used: formatGb(sample.usedBytes), total: formatGb(sample.totalBytes) })}
            secondary={t("computer.load_free", { free: formatGb(Math.max(0, sample.totalBytes - sample.usedBytes)) })}
          />
        </div>
      ) : waiting ? (
        <div className="computer-load-metrics" role="status" aria-busy="true">
          <WaitingMetric label="CPU" detail={t("computer.load_host")} />
          <WaitingMetric label={t("computer.load_memory")} detail="—" />
        </div>
      ) : (
        <div className="computer-load-empty">
          <span>
            {t(!online ? "computer.load_unavailable" : legacy ? "computer.load_upgrade" : "computer.load_unavailable")}
          </span>
          {!online ? (
            <span className="muted-meta">{t("computer.load_offline_hint")}</span>
          ) : null}
        </div>
      )}
    </section>
  );
}
