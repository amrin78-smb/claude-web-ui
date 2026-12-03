// describe/it/expect/vi come from Vitest's `globals: true` (see vitest.config.ts).
const planUsage = require('./planUsage');

const T = Date.parse('2026-12-03T12:00:00Z');
const LIVE = [
  { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-03T14:00:00Z' },
  { kind: 'seven_day', percentUsed: 61, resetsAt: '2026-12-07T00:00:00Z' },
];

describe('planUsage', () => {
  beforeEach(() => planUsage._reset());

  it('answers from the live figures the mod reports, without calling the endpoint', async () => {
    planUsage.setLive(LIVE, T);
    const fetcher = vi.fn();
    const u = await planUsage.getPlanUsage({ now: T + 1000, fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    expect(u).toMatchObject({
      source: 'live', asOf: T,
      fiveHour: { percent: 23.5, resetsAt: Date.parse('2026-12-03T14:00:00Z') },
      sevenDay: { percent: 61 },
    });
  });

  it('falls back to the endpoint, at most every 5 minutes', async () => {
    const fetcher = vi.fn(async () => { throw new Error('usage fetch failed: 500'); });
    await expect(planUsage.getPlanUsage({ now: T, fetcher })).rejects.toThrow('500');
    // Backed off: a page polling every 30 s does not hit it again.
    await expect(planUsage.getPlanUsage({ now: T + 30_000, fetcher })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps showing the last reading when the endpoint starts failing', async () => {
    planUsage.setLive(LIVE, T);
    const fetcher = vi.fn(async () => { throw new Error('usage fetch failed: 429'); });
    // Live is 20 minutes old: worth asking the endpoint, which refuses.
    const u = await planUsage.getPlanUsage({ now: T + 20 * 60_000, fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(u.fiveHour.percent).toBe(23.5);
  });

  it('ignores reports with no plan windows (an API key, a gateway)', async () => {
    planUsage.setLive([{ kind: 'spend_limit', percentUsed: 5 }], T);
    planUsage.setLive([], T);
    await expect(planUsage.getPlanUsage({ now: T, fetcher: async () => { throw new Error('no'); } })).rejects.toThrow();
  });
});
