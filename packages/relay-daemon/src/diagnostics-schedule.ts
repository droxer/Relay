/** Sample locally each second, but only send useful diagnostics to the backend. */
export class DiagnosticsSchedule {
  private failures = 0;
  private retryAt = 0;
  private warnedAt = -Infinity;
  private last?: { at: number; health: string; recoveryConfirmed: boolean };

  refresh(): void { this.last = undefined; }

  private health(snapshot: Record<string, unknown>): string {
    return JSON.stringify([snapshot.state, snapshot.causes, snapshot.incident, snapshot.recovered,
      Boolean(snapshot.quarantined), Boolean(snapshot.corrupt), snapshot.persistenceFault, snapshot.quotaExceeded, snapshot.verified]);
  }

  due(snapshot: Record<string, unknown>, now: number): boolean {
    if (now < this.retryAt) return false;
    if (!this.last) return true;
    if (this.health(snapshot) !== this.last.health) return true;
    const elapsed = now - this.last.at;
    // Recovery needs repeated observations to establish ten seconds of health
    // and forward progress. Once settled, healthy snapshots are much quieter.
    const recovering = !!snapshot.incident && snapshot.recovered !== true && snapshot.state === "healthy"
      && Array.isArray(snapshot.causes) && snapshot.causes.length === 0;
    if (recovering) return elapsed >= 5000;
    // A recovered incident stays in the local journal until the next fault.
    // Keep the first 30s follow-up for the server's recovery observation.
    const settled = !snapshot.incident || this.last.recoveryConfirmed;
    const idle = snapshot.state === "healthy" && settled && !snapshot.quarantined
      && !snapshot.corrupt && !snapshot.persistenceFault && !snapshot.quotaExceeded && snapshot.pending === 0
      && Array.isArray(snapshot.runs) && !snapshot.runs.length;
    return elapsed >= (idle ? 60_000 : 30_000);
  }

  /** Return whether this failure merits a warning; failed delivery never marks a snapshot sent. */
  failed(now: number, retryAfterMs = 0): boolean {
    this.failures++;
    this.retryAt = now + Math.max(retryAfterMs, Math.min(60_000, 5000 * 2 ** Math.min(this.failures - 1, 4)));
    if (now - this.warnedAt < 30_000) return false;
    this.warnedAt = now;
    return true;
  }

  sent(snapshot: Record<string, unknown>, now: number): void {
    this.failures = 0;
    this.retryAt = 0;
    this.warnedAt = -Infinity;
    const health = this.health(snapshot);
    const recoveryConfirmed = snapshot.recovered === true && this.last?.health === health
      && (this.last.recoveryConfirmed || now - this.last.at >= 10_000);
    this.last = { at: now, health, recoveryConfirmed };
  }
}
