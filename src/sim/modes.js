// Game modes. The game asks the active mode what to do each tick and when a boat sinks.
// A mode keeps its own state; per-player points it awards live on the player as `goals`
// so they ride along in snapshots and survive a respawn.
//
// Interface every mode implements:
//   id, name
//   reset()                       world rebuilt, fleet replaced
//   tick(now, events)             once per server tick, after boats move
//   onKill(player|null, boat, events)
//   snapshot()                    small JSON blob sent to every client in each snap
// Optional hooks a mode can add to change the rules (see game.js and smuggler.js):
//   spawnFor, canRespawn, canFire, fireCooldown, canNet, netCooldown, netHits, canSee,
//   onNetHit, onFire, onAct, onSelfDestruct, onDeal, rocketDamage, rocketHitsPlayer, onPlayerHit, onLeave, viewFor, pins; flags heat, policeRam.
import { placeOf } from './places.js';
import { typeLabel } from './boatdata.js';
import { createSmugglerMode } from './smuggler.js';
import { createDogfightMode } from './dogfight.js';

export const DEFAULT_MODE = 'bounty';

// What the lobby offers, in this order.
export const MODE_LIST = [
  { id: 'bounty', name: 'Bounty', desc: 'Everyone hunts the same named boat. First to sink it scores a goal point.' },
  { id: 'dogfight', name: 'Dog fight (Galeb G4)', desc: 'Red versus blue in Galeb G-4s. Shoot the other team. Ditch in the water and fight on from a board.' },
  { id: 'smuggler', name: 'Smuggler Run', desc: 'One player smuggles into Kotor, everyone else is police. Needs 2+ players.' },
  { id: 'free', name: 'Free roam', desc: 'No shared goal. Just disrupt the traffic.' },
];

export function createMode(id, ctx) {
  const make = MODES[id] || MODES[DEFAULT_MODE];
  return make(ctx);
}

const MODES = {
  dogfight: createDogfightMode,
  smuggler: createSmugglerMode,

  free: () => ({
    id: 'free',
    name: 'Free roam',
    reset() {},
    tick() {},
    onKill() {},
    snapshot() {
      return { id: 'free', name: 'Free roam', goal: null };
    },
  }),

  // Everyone hunts the same boat. First to sink it scores a goal point; then a new boat is named.
  bounty: (ctx) => {
    let goal = null; // { boatId, name, kind, live, place }
    let placeT = 0;
    let retryT = 0;

    function publicGoal() {
      return goal ? { ...goal, label: typeLabel(goal.kind) } : null;
    }

    function pick(exceptId) {
      const fleet = ctx.fleet();
      if (!fleet) return null;
      const players = ctx.players().filter((p) => p.playing && p.alive);
      const cands = [];
      for (const b of fleet.boats.values()) {
        if (!b.alive || b.kind === 'police' || b.id === exceptId) continue;
        // Not right on top of someone, so it's a race and not a gift.
        let near = Infinity;
        for (const p of players) near = Math.min(near, Math.hypot(p.x - b.x, p.z - b.z));
        const w = near < 300 ? 0.15 : near > 6000 ? 0.4 : 1;
        cands.push([b, w * (b.live ? 1.5 : 1)]);
      }
      if (!cands.length) return null;
      let tot = 0;
      for (const [, w] of cands) tot += w;
      let r = Math.random() * tot;
      for (const [b, w] of cands) if ((r -= w) <= 0) return b;
      return cands[cands.length - 1][0];
    }

    function assign(b) {
      goal = b ? { boatId: b.id, name: b.name, kind: b.kind, live: !!b.live, place: placeOf(b.x, b.z) } : null;
      placeT = 0;
      if (!goal) retryT = 1;
    }

    return {
      id: 'bounty',
      name: 'Bounty',
      pins: (b) => !!goal && b.id === goal.boatId,
      reset() {
        goal = null;
        retryT = 0;
      },
      tick(now, events) {
        const fleet = ctx.fleet();
        if (!fleet) return;
        const dt = ctx.dt;
        if (goal) {
          const b = fleet.get(goal.boatId);
          if (!b || !b.alive) {
            // Went off AIS or otherwise vanished without anyone claiming it.
            const lost = goal;
            assign(pick(lost.boatId));
            events.push({ type: 'event', kind: 'goal', reason: 'lost', done: { name: lost.name, kind: lost.kind }, next: publicGoal() });
            return;
          }
          placeT -= dt;
          if (placeT <= 0) {
            placeT = 1;
            goal.place = placeOf(b.x, b.z);
            goal.name = b.name;
          }
          return;
        }
        retryT -= dt;
        if (retryT > 0) return;
        assign(pick());
        if (goal) events.push({ type: 'event', kind: 'goal', reason: 'new', next: publicGoal() });
      },
      onKill(p, b, events) {
        if (!goal || b.id !== goal.boatId) return;
        const done = { name: goal.name, kind: goal.kind, place: placeOf(b.x, b.z) };
        if (p) p.goals = (p.goals || 0) + 1;
        assign(pick(b.id));
        events.push({
          type: 'event',
          kind: 'goal',
          reason: p ? 'won' : 'lost',
          by: p ? p.id : '',
          byName: p ? p.name || p.id : '',
          goals: p ? p.goals : 0,
          done,
          next: publicGoal(),
        });
      },
      snapshot() {
        return { id: 'bounty', name: 'Bounty', goal: publicGoal() };
      },
    };
  },
};
