import { describe, expect, it } from 'vitest';
import { Grant } from '../../src/grant.ts';
import { TestClock } from '../support/clock.ts';

const info = { session: 's', generation: 1, client: 'c', agent: '', site: 'x', account: 'a', mode: 'write' as const, priority: 3 };
function granted({ leaseMs = 120_000, lasts = 1_500_000 } = {}) {
  const clock = new TestClock('2026-12-23T11:00:00Z');
  return { clock, grant: new Grant(info, clock, leaseMs, clock.now() + lasts) };
}
const reason = (grant: Grant) => {
  try {
    grant.check();
    return null;
  } catch (error) {
    return (error as { reason: string }).reason;
  }
};

describe('grant', () => {
  it('expires without activity, and lasts while there is some', () => {
    const { clock, grant } = granted();
    for (let i = 0; i < 3; i += 1) {
      clock.advance(119_000);
      expect(reason(grant)).toBeNull();
      grant.renew();
    }
    clock.advance(121_000);
    expect(reason(grant)).toBe('session_expired');
  });

  it('never lasts more than its end, whatever the renewals', () => {
    const { clock, grant } = granted({ lasts: 200_000 });
    clock.advance(119_000);
    grant.renew();
    clock.advance(81_000);
    expect(reason(grant)).toBe('limit_reached');
    grant.renew();
    expect(() => grant.beginWork()).toThrow('limit_reached');
  });

  it('wakes up whoever waits, and discards what they were waiting for', async () => {
    const { grant } = granted();
    const sleeping = grant.sleep(60_000);
    const { promise, resolve } = Promise.withResolvers<string>();
    const reading = grant.race(promise);
    grant.stop('preempted', 'x');
    resolve('late');
    await expect(sleeping).rejects.toMatchObject({ reason: 'preempted' });
    await expect(reading).rejects.toMatchObject({ reason: 'preempted' });
    await expect(grant.race(Promise.resolve('new'))).rejects.toMatchObject({ reason: 'preempted' });
  });

  it('a submission can end before it yields, but not for longer than allowed', () => {
    const answered = granted();
    answered.grant.beginSubmission();
    answered.grant.yield('preempted', 'x', 60_000);
    expect(reason(answered.grant)).toBeNull();
    answered.grant.endSubmission();
    expect(reason(answered.grant)).toBe('preempted');

    const slow = granted();
    slow.grant.beginSubmission();
    slow.grant.yield('preempted', 'x', 60_000);
    slow.clock.advance(59_000);
    expect(reason(slow.grant)).toBeNull();
    slow.clock.advance(1_001);
    expect(reason(slow.grant)).toBe('preempted');
  });

  it('interrupting an execution leaves the session for the next one', () => {
    const { grant } = granted();
    grant.interrupt('cancelled', 'x', 0);
    expect(reason(grant)).toBe('cancelled');
    grant.endWork();
    grant.beginWork();
    expect(reason(grant)).toBeNull();
  });
});
