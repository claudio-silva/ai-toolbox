import { expect, it, vi } from 'vitest';
import { pidOf, until, withProgram } from './support/program.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const { agent, browsers, cli, cliWith, send, service } = withProgram();

it('the user takes the browser and gives it back, and the end of Chrome or of the service breaks nothing', async () => {
  const [first, second] = [await agent(), await agent()];
  const { session } = await first('browser_session', { action: 'open' });
  const waiting = second('browser_run', send('Ana'));
  await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 1);
  process.kill(pidOf((await browsers())[0]!));
  // The session that lost its Chrome does not hold the other one.
  expect(await waiting).toMatchObject({ status: 'done' });
  expect(await first('browser_run', { session, steps: [{ look: true }] })).toMatchObject({ stoppedAt: { reason: 'session_expired' } });

  await cli('pause');
  expect(await first('browser_run', send('Rui'))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'user_active' } });
  expect(await browsers()).toHaveLength(1);
  // Asking for it again opens it again, if it was closed meanwhile.
  process.kill(pidOf((await browsers())[0]!));
  await until(async () => (await browsers()).length === 0);
  await cli('pause');
  expect(await browsers()).toHaveLength(1);
  await cli('resume');
  expect(await first('browser_run', send('Eva'))).toMatchObject({ status: 'done' });
  // Nothing is left behind by a service that could not end by itself, not even when Chrome is with the user.
  await cli('pause');
  process.kill(service().pid, 'SIGKILL');
  await until(async () => (await browsers()).length === 0);
  await expect(cliWith({ VIRTUAL_WEB_USER_CHROME: '/bin/false' }, 'pause')).rejects.toMatchObject({ stderr: expect.stringContaining('did not open') });
  await cli('stop');
  await cli('resume');
});

it('a service that is killed leaves no Chrome behind, and the next one uses the same profile', async () => {
  const call = await agent();
  await call('browser_run', send('Ana'));
  process.kill(service().pid, 'SIGKILL');
  await until(async () => (await browsers()).length === 0);
  expect(await call('browser_run', send('Rui'))).toMatchObject({ status: 'done' });
});
