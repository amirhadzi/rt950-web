// Local, bounded copies of the firmware's decoded records. Browser observation
// time is not a claim about the original over-the-air reception time.
export class EventCapture {
  constructor(limit = 500) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2000)
      throw new RangeError("Invalid event history limit");
    this.limit = limit;
    this.reset();
  }
  reset(source = null) {
    this.source = source;
    this.records = new Map();
    this.total = 0;
    this.evicted = 0;
    this.gaps = 0;
    this.restarts = 0;
    this.newest = null;
    this.oldest = 0xffffffff;
  }
  accept(page, { latest = true, now = new Date().toISOString() } = {}) {
    if (!page || !Array.isArray(page.records) || page.records.length > 100)
      throw new Error("Invalid decoded-event page");
    const records = page.records;
    for (const r of records)
      if (
        !Number.isInteger(r.seq) ||
        r.seq < 0 ||
        r.seq > 0xffffffff ||
        !Number.isInteger(r.ago_s) ||
        r.ago_s < 0 ||
        typeof r.text !== "string" ||
        typeof r.name !== "string"
      )
        throw new Error("Invalid decoded-event record");
    const newest = records.length
      ? Math.max(...records.map((r) => r.seq))
      : null;
    if (
      latest &&
      newest !== null &&
      this.newest !== null &&
      newest < this.newest
    ) {
      this.records.clear();
      this.oldest = 0xffffffff;
      this.newest = null;
      this.restarts++;
    }
    if (
      latest &&
      this.newest !== null &&
      records.length &&
      Math.min(...records.map((r) => r.seq)) > this.newest + 1
    )
      this.gaps++;
    this.total = Number.isSafeInteger(page.total) ? page.total : records.length;
    if (!latest && !records.length) this.oldest = 0;
    for (const r of records) {
      this.records.set(r.seq, {
        ...r,
        observedAt: now,
        connection: this.source,
        synthetic: this.source === "demo",
      });
      this.oldest = Math.min(this.oldest, r.seq);
      this.newest = Math.max(this.newest ?? 0, r.seq);
    }
    // Keep the most recent records. Paging older history cannot grow the buffer.
    for (const seq of [...this.records.keys()]
      .sort((a, b) => b - a)
      .slice(this.limit)) {
      this.records.delete(seq);
      this.evicted++;
    }
    return this.visible();
  }
  visible(source = "all") {
    return [...this.records.values()]
      .filter((r) => source === "all" || String(r.src) === source)
      .sort((a, b) => b.seq - a.seq);
  }
  json(source = "all") {
    return JSON.stringify(
      {
        schema: "rt950.events.v1",
        connection: this.source,
        synthetic: this.source === "demo",
        ageTimebase: "radio_seconds_before_read",
        historyLimit: this.limit,
        evicted: this.evicted,
        possibleGaps: this.gaps,
        radioLogRestarts: this.restarts,
        records: this.visible(source),
      },
      null,
      2,
    );
  }
}
