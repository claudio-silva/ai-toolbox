/**
 * A simulated user of Windows, for `test/windows.ts`, and a witness that tells its events from those of the service
 * and from those of a person who is really there. The user is another process, as any remote access is.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { loadKoffi } from '../../src/windows/koffi.ts';
import { isFromTouch, originOf } from '../../src/windows/origin.ts';
import { win32, type Emission, type HookEvent, type Message } from '../../src/windows/win32.ts';

const SELF = fileURLToPath(import.meta.url);
const SIMULATED = 0x51_4d;

export const Kind = { Move: 1, Release: 2, Simulated: 3, Person: 4, Key: 5, Button: 6 } as const;
/** The presses and the movements of the service. */
export const isAction = ({ kind }: Seen): boolean => kind === Kind.Move || kind === Kind.Key || kind === Kind.Button;
export interface Seen {
  kind: number;
  /** In nanoseconds, of the clock that all processes share. */
  at: bigint;
}

const MAX = 100_000;
const [COUNT, MARK, PEN, THREAD, ENDED] = [0, 1, 2, 3, 4];
interface Log {
  slots: Int32Array<SharedArrayBuffer>;
  kinds: Int32Array<SharedArrayBuffer>;
  times: BigInt64Array<SharedArrayBuffer>;
}

/** Writes down whose is each event that Windows delivers. */
export class Witness {
  private readonly log: Log = {
    slots: new Int32Array(new SharedArrayBuffer(20)),
    kinds: new Int32Array(new SharedArrayBuffer(MAX * 4)),
    times: new BigInt64Array(new SharedArrayBuffer(MAX * 8)),
  };

  static async start(): Promise<Witness> {
    const witness = new Witness();
    const worker = new Worker(SELF, { workerData: { witness: witness.log } });
    worker.unref();
    await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject));
    return witness;
  }

  set mark(mark: number) {
    Atomics.store(this.log.slots, MARK, mark);
  }

  /** Events that Windows makes from the pen of the simulated user cannot have its mark. */
  set pen(isExpected: boolean) {
    Atomics.store(this.log.slots, PEN, isExpected ? 1 : 0);
  }

  get count(): number {
    return Atomics.load(this.log.slots, COUNT);
  }

  since(from: number): Seen[] {
    return Array.from({ length: this.count - from }, (_, index) => ({ kind: this.log.kinds[from + index]!, at: this.log.times[from + index]! }));
  }

  /** Somebody is really using the machine. */
  get sawPerson(): boolean {
    return this.log.kinds.subarray(0, this.count).includes(Kind.Person);
  }

  stop(): void {
    const { slots } = this.log;
    const thread = Atomics.exchange(slots, THREAD, 0);
    if (thread === 0) return;
    win32().PostThreadMessageW(thread, 0x12, 0, 0);
    Atomics.wait(slots, ENDED, 0, 1000);
  }
}

function witness({ slots, kinds, times }: Log): void {
  const w = win32();
  const see = (event: HookEvent, isKey: boolean, own: number): boolean => {
    const extra = Number(event.dwExtraInfo);
    const origin = originOf({ isKey, scan: event.scanCode, mark: extra }, Atomics.load(slots, MARK));
    const isSimulated = extra === SIMULATED || (Atomics.load(slots, PEN) === 1 && isFromTouch(extra));
    if (origin !== 'own' && origin !== 'user') return false;
    const index = Atomics.load(slots, COUNT);
    if (index >= MAX) return false;
    kinds[index] = origin === 'own' ? own : isSimulated ? Kind.Simulated : Kind.Person;
    times[index] = process.hrtime.bigint();
    Atomics.store(slots, COUNT, index + 1);
    return false;
  };
  const unhook = [
    w.hook(13, (_, event) => see(event, true, event.flags & 0x80 ? Kind.Release : Kind.Key)),
    w.hook(14, (message, event) => see(event, false, message === 0x202 || message === 0x205 ? Kind.Release : message === 0x201 || message === 0x204 ? Kind.Button : Kind.Move)),
  ];
  Atomics.store(slots, THREAD, w.GetCurrentThreadId());
  // Without it the thread would stay inside Windows, and the process could not end.
  w.SetTimer(0, 0, 200, null);
  parentPort!.postMessage(null);
  const message: Message = { message: 0 };
  while (w.GetMessageW(message, 0, 0, 0) > 0) w.DispatchMessageW(message);
  for (const end of unhook) end();
  Atomics.store(slots, ENDED, 1);
  Atomics.notify(slots, ENDED);
}

type Device = 'finger' | 'instant finger' | 'pen' | 'pen that hovers';

/** A finger stays for a tenth of a second, as that of a person, and an instant one leaves at once. `hold` presses F13, which does nothing, and `letGo` releases it. A finger and a pen have to be over a window of the trial. */
export type Gesture = 'move' | 'click' | 'key' | 'hold' | 'letGo' | { device: Device; x: number; y: number };

export class SimulatedUser {
  private readonly child: ChildProcess;

  private constructor(child: ChildProcess) {
    this.child = child;
  }

  static async start(): Promise<SimulatedUser> {
    const child = fork(SELF, ['user'], { execArgv: [] });
    await new Promise((resolve) => child.once('message', resolve));
    return new SimulatedUser(child);
  }

  /** Resolves with the instant right before the first event. */
  act(gesture: Gesture): Promise<bigint> {
    return new Promise((resolve) => {
      this.child.once('message', (at) => resolve(BigInt(at as string)));
      this.child.send({ gesture });
    });
  }

  stop(): void {
    this.child.disconnect();
  }
}

const key = (scan: number, up: boolean): Emission => ({ key: { scan, flags: up ? 0xa : 0x8 } });

function beUser(): void {
  const w = win32();
  const gestures: Record<Extract<Gesture, string>, Emission[]> = {
    move: [{ mouse: { flags: 1, x: 3, y: 0 } }],
    click: [{ mouse: { flags: 2 } }, { mouse: { flags: 4 } }],
    // J, which the texts of the trials do not have.
    key: [key(0x24, false), key(0x24, true)],
    hold: [key(0x64, false)],
    letGo: [key(0x64, true)],
  };
  const devices = new Map<string, ReturnType<typeof createDevice>>();
  const deviceFor = (device: Device) => {
    const kind = device.endsWith('finger') ? 'finger' : 'pen';
    const act = devices.get(kind) ?? createDevice(kind);
    devices.set(kind, act);
    return act;
  };
  process.on('message', ({ gesture }: { gesture: Gesture }) => {
    const act = typeof gesture === 'object' ? deviceFor(gesture.device) : null;
    const at = process.hrtime.bigint();
    if (typeof gesture === 'string') w.send(gestures[gesture], SIMULATED);
    else act!(gesture);
    process.send!(String(at));
  });
  process.on('disconnect', () => process.exit());
  process.send!('ready');
}

/** Touch, or a pen, like those of remote access. What it sends does not pass through `SendInput`. */
function createDevice(kind: string): (gesture: Extract<Gesture, object>) => void {
  const type = kind === 'finger' ? 2 : 3;
  const user32 = loadKoffi().load('user32.dll');
  win32().usePhysicalPixels();
  const create = user32.func('intptr_t __stdcall CreateSyntheticPointerDevice(uint32_t type, uint32_t count, uint32_t feedback)');
  const inject = user32.func('int __stdcall InjectSyntheticPointerInput(intptr_t device, const uint8_t *info, uint32_t count)');
  const handle = create(type, 1, 3) as number;
  if (!handle) throw new Error(`Windows refused the simulated ${kind}`);
  const [IN_RANGE, IN_CONTACT, DOWN, UPDATE, UP] = [0x2, 0x4, 0x1_0000, 0x2_0000, 0x4_0000];
  return ({ device, x, y }) => {
    const send = (flags: number, dx: number) => {
      // POINTER_TYPE_INFO with a POINTER_PEN_INFO or, without optional fields, a POINTER_TOUCH_INFO.
      const info = Buffer.alloc(152);
      info.writeUInt32LE(type, 0);
      info.writeUInt32LE(type, 8);
      info.writeUInt32LE(flags, 8 + 12);
      info.writeInt32LE(x + dx, 8 + 32);
      info.writeInt32LE(y, 8 + 36);
      if (type === 3) {
        info.writeUInt32LE(flags & IN_CONTACT ? 512 : 0, 8 + 96 + 8);
        info.writeUInt32LE(1, 8 + 96 + 4);
      }
      if (!inject(handle, info, 1)) throw new Error(`Windows refused the input of the simulated ${kind}`);
    };
    if (type === 3) for (let dx = 0; dx < 5; dx += 1) send(IN_RANGE | UPDATE, dx);
    if (device !== 'pen that hovers') {
      send(IN_RANGE | IN_CONTACT | DOWN, 5);
      for (let left = device === 'finger' ? 10 : 0; left > 0; left -= 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        send(IN_RANGE | IN_CONTACT | UPDATE, 5);
      }
      send(type === 3 ? IN_RANGE | UP : UP, 5);
    }
    if (type === 3) send(UPDATE, 5);
  };
}

if (!isMainThread && (workerData as { witness?: Log } | null)?.witness) witness((workerData as { witness: Log }).witness);
else if (isMainThread && process.argv[1] === SELF && process.argv[2] === 'user') beUser();
