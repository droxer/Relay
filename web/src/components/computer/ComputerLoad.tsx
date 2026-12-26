import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { LOAD_TTL_MS, needsLoadUpgrade, type LiveLoad } from "../../hooks/useComputerLoads";

function Metric({ label, percent, detail }: { label: string; percent: number; detail: string }) {
  return <div>
    <div className="computer-card-section-head">
      <span>{label}</span><strong className="tnum">{Math.round(percent)}%</strong>
    </div>
    <div className="computer-load-track" aria-hidden="true">
      <div data-high={percent >= 90} style={{ width: `${percent}%` }} />
    </div>
    <span className="computer-load-detail">{detail}</span>
  </div>;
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
  const gb = (bytes: number) => Number((bytes / 2 ** 30).toFixed(1));
  return <section className="computer-card-section computer-load">
    <div className="computer-card-section-head">
      <h3 className="computer-card-section-title">{t("computer.live_load")}</h3>
      {sample && <span className="computer-load-detail">{age < 1000 ? t("computer.load_now")
        : t("computer.load_updated", { seconds: Math.floor(age / 1000) })}</span>}
    </div>
    {sample ? <div className="computer-load-metrics">
      <Metric label="CPU" percent={sample.cpuPercent} detail={t("computer.load_host")} />
      <Metric label={t("computer.load_memory")} percent={100 * sample.usedBytes / sample.totalBytes}
        detail={t("computer.load_used", { used: gb(sample.usedBytes), total: gb(sample.totalBytes) })} />
    </div> : <span className="computer-load-detail">{t(!online ? "computer.load_unavailable"
      : legacy ? "computer.load_upgrade" : load === undefined ? "computer.load_waiting" : "computer.load_unavailable")}</span>}
  </section>;
}
