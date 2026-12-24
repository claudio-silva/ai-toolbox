/**
 * A service in a process of its own, which dies at a chosen moment without any chance to tidy up.
 * It receives in a file what the test prepared, and it is always the test that looks at what was left.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configSchema, type ConfigInput, type Secrets } from '../../src/config.ts';
import { Service } from '../../src/service.ts';
import { SimulatedInputSource, SimulatedNotice } from '../../src/user/simulated.ts';
import { seeded, TestClock } from './clock.ts';
import { readLog, Wire } from './wire.ts';

/** The points at which the process may die: a click that comes before the one with the effect, those of the effect, in order, and the arrival of the user. */
export type Moment = 'touched' | 'line-break' | 'action-line' | 'before-press' | 'pressed' | 'released' | 'result-line' | 'stored' | 'user-arrives';

export interface CrashPlan {
  moment: Moment;
  config: ConfigInput;
  secrets: Secrets;
  start: string;
  client: string;
  body: Record<string, unknown>;
}

const { moment, config, secrets, start, client, body } = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as CrashPlan;
const die = () => process.kill(process.pid, 'SIGKILL');
const source = new SimulatedInputSource();
const wire = new Wire();
wire.install();
const service = await Service.start({ config: configSchema.parse(config), secrets, clock: new TestClock(start), random: seeded(1), machine: { source, notice: new SimulatedNotice() } });

const effectStarted = () => {
  const last = readLog(join(config.dataDir, 'actions.jsonl')).at(-1);
  return last?.kind === 'action' && last.write !== undefined;
};
let clicked = false;
const isTouching = () => {
  const last = readLog(join(config.dataDir, 'actions.jsonl')).at(-1);
  return last?.kind === 'action' && /^(withdraw|fields\.)/.test(last.step);
};
wire.onSend = ({ params }) => {
  if (moment === 'user-arrives' && params.type === 'keyDown') {
    source.emit();
    die();
  }
  // Called before the message leaves: neither the key nor the button is ever pressed.
  if (moment === 'line-break' && params.type === 'keyDown' && params.key === 'Enter') die();
  if (moment === 'before-press' && params.type === 'mousePressed' && effectStarted()) die();
  if (moment === 'pressed' && params.type === 'mouseReleased' && effectStarted()) die();
  if ((moment === 'released' || moment === 'touched') && clicked) die();
  if (params.type === 'mouseReleased' && (effectStarted() || (moment === 'touched' && isTouching()))) clicked = true;
};
if (moment === 'stored') {
  const { store } = service.runs as unknown as { store: Record<string, (...args: unknown[]) => unknown> };
  const original = store.resolveEffect!.bind(store);
  store.resolveEffect = (...args) => {
    original(...args);
    die();
  };
}
let effectLine = 0;
service.journal.onLine((line) => {
  if (line.kind === 'action' && line.write) {
    effectLine = line.seq;
    if (moment === 'action-line') die();
  }
  if (moment === 'result-line' && line.kind === 'action_result' && line.action === effectLine) die();
});
let answer = await service.runs.run(client, { ...body, epoch: service.sessions.epoch });
while (answer.status === 'running') answer = await service.runs.result(client, answer.run);
