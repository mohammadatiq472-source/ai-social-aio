import type { EntityId, Intent } from '../core/types';
import type { World } from '../core/world';
import { phaseAtHour, phaseAtWorldTime, type SchedulePhase } from './schedule';
import { greetLineAt } from './greet';
import type { AgentSystem } from './system';

type Point = readonly [number, number];
type Stop = { position: Point; lines?: readonly string[]; clip?: string };
type Schedule = Partial<Record<SchedulePhase, Stop>>;
type MoveRoute = (id: EntityId, target: Point) => readonly Intent[] | null;

interface Npc {
  id: EntityId;
  name: string;
  schedule: Schedule;
  owner: string | null;
  phase: SchedulePhase | null;
  arrival: Stop | null;
  lineIndex: number;
}

export const NPC_LIMIT = 8;

/** Uses the same intent queue as remote agents. Only the current controller may feed it. */
export class NpcSystem {
  private readonly npcs = new Map<EntityId, Npc>();
  private route: MoveRoute;

  constructor(private readonly world: World, private readonly agents: AgentSystem, private readonly canPlay: (id: EntityId, clip: string) => boolean) {
    this.route = (id, [x, z]) => {
      const actor = this.world.getActor(id);
      return actor ? [{ t: 'move', to: [x, actor.transform.p[1], z] }] : null;
    };
  }

  setRoute(route: MoveRoute): void {
    this.route = route;
  }

  list() {
    return [...this.npcs.values()].map((npc) => this.view(npc));
  }

  create(id: EntityId, name: string, home: Point, schedule: Schedule) {
    if (this.npcs.has(id)) return { ok: false as const, reason: 'npc_exists' as const };
    if (this.npcs.size >= NPC_LIMIT) return { ok: false as const, reason: 'npc_limit' as const };
    this.agents.join({ id, name, spawnPos: [home[0], 0, home[1]] });
    const npc = { id, name, schedule, owner: null, phase: null, arrival: null, lineIndex: 0 };
    this.npcs.set(id, npc);
    return { ok: true as const, data: this.view(npc) };
  }

  control(id: EntityId, operator: string, mode: 'takeover' | 'release', action?: Intent) {
    const npc = this.npcs.get(id);
    const runtime = this.agents.get(id);
    if (!npc || !runtime) return { ok: false as const, reason: 'npc_not_found' as const };
    const remaining = runtime.executor.oneShotRemainingMs;
    if ((npc.owner && npc.owner !== operator) || remaining > 0) {
      return { ok: false as const, reason: 'busy' as const, remaining_ms: remaining };
    }
    if (mode === 'release' && !npc.owner) return { ok: true as const, data: this.view(npc) };

    let intents: readonly Intent[] = action ? [action] : [];
    if (action?.t === 'move') {
      const route = this.route(id, [action.to[0], action.to[2]]);
      if (!route || route.length > runtime.queue.capacity) return { ok: false as const, reason: 'no_path' as const };
      intents = route;
    }
    if (action?.t === 'emote' && !this.canPlay(id, action.name)) {
      return { ok: false as const, reason: 'missing_clip' as const };
    }
    if (mode === 'release' || npc.owner !== operator || action) {
      runtime.queue.clear();
      runtime.executor.reset();
      npc.arrival = null;
    }
    npc.owner = mode === 'takeover' ? operator : null;
    npc.phase = null;
    this.agents.submitMany(id, intents);
    return { ok: true as const, data: this.view(npc) };
  }

  remove(id: EntityId, operator: string) {
    const npc = this.npcs.get(id);
    if (!npc) return { ok: false as const, reason: 'npc_not_found' as const };
    if (npc.owner && npc.owner !== operator) return { ok: false as const, reason: 'busy' as const, remaining_ms: 0 };
    this.agents.leave(id);
    this.npcs.delete(id);
    return { ok: true as const, data: { id } };
  }

  tick(worldHour?: number): void {
    const phase = worldHour === undefined ? phaseAtWorldTime(this.world.now) : phaseAtHour(worldHour);
    for (const npc of this.npcs.values()) {
      const runtime = this.agents.get(npc.id);
      if (npc.owner || !runtime || runtime.executor.oneShotRemainingMs > 0) continue;
      if (npc.phase !== phase) {
        runtime.queue.clear();
        runtime.executor.reset();
        npc.phase = phase;
        npc.arrival = null;
        const stop = npc.schedule[phase];
        if (!stop) continue;
        const intents = this.route(npc.id, stop.position);
        if (!intents || intents.length > runtime.queue.capacity) continue;
        npc.arrival = stop;
        this.agents.submitMany(npc.id, intents);
      }
      const stop = npc.arrival;
      if (!stop || runtime.executor.busy || runtime.queue.size > 0) continue;
      npc.arrival = null;
      const actor = this.world.getActor(npc.id);
      if (!actor || Math.hypot(actor.transform.p[0] - stop.position[0], actor.transform.p[2] - stop.position[1]) > 1) continue;
      const line = stop.lines && greetLineAt(stop.lines, npc.lineIndex++);
      if (line) this.agents.submit(npc.id, { t: 'say', text: line });
      if (stop.clip && this.canPlay(npc.id, stop.clip)) this.agents.submit(npc.id, { t: 'emote', name: stop.clip });
    }
  }

  private view(npc: Npc) {
    return {
      id: npc.id, name: npc.name, avatar_key: 'whale-girl',
      controller: npc.owner ? 'agent' : 'schedule',
      phase: npc.phase,
      position: this.world.getActor(npc.id)?.transform.p ?? null,
      busy_remaining_ms: this.agents.get(npc.id)?.executor.oneShotRemainingMs ?? 0,
    };
  }
}
