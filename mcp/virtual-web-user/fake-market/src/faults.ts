import { z } from 'zod';

export const ACTIONS = ['page', 'login', 'upload', 'publish', 'edit', 'withdraw', 'message', 'ship', 'feed'] as const;
export type Action = (typeof ACTIONS)[number];

const match = z
  .strictObject({
    action: z.enum(ACTIONS).optional(),
    method: z.enum(['GET', 'POST']).optional(),
    /** Exact path, or a prefix when it ends with `*`. */
    path: z.string().optional(),
  })
  .optional();
const times = z.union([z.int().positive(), z.literal('always')]).default(1);
const common = { match, times };

export const faultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('drop-after'), mode: z.enum(['cut', 'hang']).default('cut'), ...common }),
  z.strictObject({ kind: z.literal('drop-before'), mode: z.enum(['cut', 'hang']).default('cut'), ...common }),
  z.strictObject({ kind: z.literal('challenge'), ...common }),
  z.strictObject({ kind: z.literal('session-expired'), ...common }),
  z.strictObject({ kind: z.literal('slow'), delayMs: z.int().positive().max(120_000), ...common }),
  z.strictObject({ kind: z.literal('purchase-during-withdraw'), buyer: z.string().optional(), ...common }),
  z.strictObject({ kind: z.literal('reject-image-format'), formats: z.array(z.string()).min(1).default(['image/webp']), ...common }),
]);

export type FaultInput = z.input<typeof faultSchema>;
export type FaultKind = FaultInput['kind'];
export type Fault = z.output<typeof faultSchema>;

export interface RequestInfo {
  method: string;
  path: string;
  action: Action | null;
}

export class Faults {
  pending: Fault[] = [];

  add(input: FaultInput): Fault {
    const fault = faultSchema.parse(input);
    this.pending.push(fault);
    return fault;
  }

  clear(): void {
    this.pending = [];
  }

  /** Returns the first matching fault of a kind and consumes one of its uses. */
  take<K extends FaultKind>(kind: K, request: RequestInfo, accepts?: (fault: Extract<Fault, { kind: K }>) => boolean) {
    const index = this.pending.findIndex(
      (fault) => fault.kind === kind && matches(fault, request) && (accepts?.(fault as Extract<Fault, { kind: K }>) ?? true),
    );
    const fault = this.pending[index] as Extract<Fault, { kind: K }> | undefined;
    if (!fault) return undefined;
    if (typeof fault.times === 'number') {
      fault.times -= 1;
      if (fault.times === 0) this.pending.splice(index, 1);
    }
    return fault;
  }
}

/** The action each kind of fault applies to when it does not name one. */
const IMPLIED: Partial<Record<FaultKind, Action[]>> = {
  'purchase-during-withdraw': ['withdraw'],
  'reject-image-format': ['upload'],
};

function matches(fault: Fault, request: RequestInfo): boolean {
  const implied = IMPLIED[fault.kind];
  if (implied && (!request.action || !implied.includes(request.action))) return false;
  const filter = fault.match;
  if (!filter) return true;
  if (filter.action && filter.action !== request.action) return false;
  if (filter.method && filter.method !== request.method) return false;
  if (filter.path) {
    return filter.path.endsWith('*') ? request.path.startsWith(filter.path.slice(0, -1)) : request.path === filter.path;
  }
  return true;
}
