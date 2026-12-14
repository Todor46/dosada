// The rules screen: what each game mode is about, who wins, what the police and the party do.
// Opened with H, from the lobby and from the in-game menu. Numbers here mirror the tuning in
// src/sim/smuggler.js, src/sim/step.js and src/sim/game.js: change both together.

const TABS = [
  {
    id: 'smuggler',
    name: '📦 Smuggler Run',
    html: `
      <p class="lead">One player is the <b>smuggler</b>, everyone else is <b>police</b>. Needs 2+ players. A round lasts
      <b>12 minutes</b>, and the smuggler role rotates every round. Anyone who joins mid-round is police.</p>

      <h3>Who wins the round</h3>
      <div class="cols">
        <div><h4 class="smug">Smuggler wins if</h4><ul>
          <li>he reaches <b>Kotor port</b> (the gold light column, 150 m ring);</li>
          <li>someone <b>overdoses</b> at the boat party he supplied;</li>
          <li>a cop <b>sinks a civilian boat</b>.</li>
        </ul></div>
        <div><h4 class="pol">Police win if</h4><ul>
          <li>they <b>destroy the smuggler</b> (by ramming);</li>
          <li>the <b>clock runs out</b>.</li>
        </ul></div>
      </div>
      <p>A win scores 1 point: to the smuggler, or to every cop. If the smuggler leaves, the round is void.</p>

      <h3>📦 The smuggler</h3>
      <ul>
        <li>Starts at open sea off Mamula. His jet surf is <b>faster than the police</b>, but burns <b>fuel</b>: a full tank is
          about 45 s of boost or 2.5 min of cruising. Empty means paddling.</li>
        <li>On his surf he is <b>visible</b> to the police.</li>
        <li><kbd>E</kbd> next to a civilian boat (within 8 m) <b>steals it</b>. He drives it like that boat, and to the police it
          looks like ordinary traffic: no marker, and their nets don't catch it. It <b>refuels</b> him gradually, to a full tank
          after 5 s aboard (bail early and the tank is only part-full). <kbd>E</kbd> again bails out onto the surf.</li>
        <li><b>Cover blown</b> for 10 s when he fires, gets rammed, gets netted or deals. The police then see where he is,
          though a stolen boat still looks like a civilian boat.</li>
        <li><b>Bazooka</b> (<kbd>Space</kbd>/<kbd>Click</kbd>): hits police only, <b>kills a cop in one shot</b>, 6 s cooldown,
          ~150 m range. Cops come back at a police post after 3 s.</li>
        <li>He doesn't respawn: if he dies, the police win.</li>
      </ul>

      <h3>🚔 The police</h3>
      <ul>
        <li>Start at the police posts: Kumbor, Bijela, Tivat, Verige, Herceg Novi, Perast. No bazooka.</li>
        <li>The arrow at the top points to the smuggler: <b class="smug">red</b> while he's visible,
          <b class="grey">grey "LAST SEEN"</b> once he's hidden in a stolen boat. Once the party has been
          dosed, it points to the party instead.</li>
        <li><b>Net</b> (<kbd>Click</kbd> or <kbd>F</kbd>, 30 s cooldown, ~140 m): slows him to a third of his speed with no boost
          for 4 s, and blows his cover.</li>
        <li><b>Ram</b> him at speed to hurt him: 10 damage, or <b>30 while he's netted</b>. So net first, then ram.
          Ramming a stolen boat he's driving hurts him too.</li>
        <li><b>Careful:</b> rams also damage civilian boats. Sink one and the police lose the round.</li>
        <li><kbd>K</kbd> self-destructs your surf: you're back at a police post 3 s later. Handy when you're stuck or far away.</li>
      </ul>

      <h3>🎉 The boat party</h3>
      <ul>
        <li>Four boats rafted up deep in the bay, blasting music under sweeping lights. It's on the map, and you can hear it.</li>
        <li>The smuggler pulls alongside (within 45 m) and presses <kbd>G</kbd> to <b>sell drugs</b>. That blows his cover,
          and he can deal again only after a 2 min cooldown.</li>
        <li>From then on the police have <b>60 seconds</b> to get a cop within 40 m of the raft and break it up. If they don't,
          someone overdoses and the <b>smuggler wins</b>.</li>
        <li>A party that is broken up (or sunk) goes home, and a new one starts somewhere else about 25 s later.</li>
      </ul>`,
  },
  {
    id: 'bounty',
    name: '🎯 Bounty',
    html: `
      <p class="lead">Everyone hunts the <b>same named boat</b>. The first player to sink it scores a <b>goal point</b>,
      then a new target is named. Most goal points leads the board.</p>
      <ul>
        <li>The target's name, type and whereabouts are shown at the top of the screen; the arrow turns red and reads
          TARGET when it points at it.</li>
        <li>If the target slips away (a real vessel can drop off AIS), a new one is picked and nobody scores.</li>
        <li>Rockets don't hurt other players. Slow your rivals down instead: <kbd>F</kbd> throws a <b>net</b>, which slows
          whoever it wraps for 4 s (30 s cooldown).</li>
        <li>Sinking other boats on the way still scores points and draws the police (see <b>Basics</b>).</li>
        <li>Goal points survive dying.</li>
      </ul>`,
  },
  {
    id: 'dogfight',
    name: '✈ Dog fight',
    html: `
      <p class="lead">Red versus blue in <b>Galeb G-4s</b>. You join whichever team has fewer pilots. Tied teams flip a coin.
      Shoot the other team. A teammate's rockets pass through you.</p>
      <ul>
        <li>A Galeb takes the same rockets as a boat about 15 m long: <b>two solid hits</b>, or three that only catch a wing.</li>
        <li>Blue takes off at the western mark, red at the eastern one, 50 m apart in line abreast, noses toward the other team.</li>
        <li>Fly into the <b>land</b> and you die and respawn with your flight. Fly into the <b>water</b>, or get shot down, and the Galeb
          plunges in, slaps flat half under, and after <b>3 seconds</b> you climb onto a board next to the wreck.</li>
        <li>First team to <b>10 shoot-downs</b> wins. A shot-down pilot is still alive on the board.</li>
        <li>On the board you have the usual rockets and boost. Aim <b>up</b> and a rocket reaches <b>700 m</b>, enough to hit a Galeb overhead.
          One hit from a jet destroys you on the board.</li>
        <li><kbd>E</kbd> beside a boat, or just ram it, and you <b>hide aboard</b>. You look like that boat. <kbd>E</kbd> again hops back onto the board.
          If that boat is sunk, you spawn again with your flight.</li>
      </ul>`,
  },
  {
    id: 'free',
    name: '🌊 Free roam',
    html: `
      <p class="lead">No shared goal. Disrupt the traffic of Boka Bay and run up your score.</p>
      <ul>
        <li>Everything in <b>Basics</b> applies: points per boat, combos, and the police that come after you.</li>
        <li>Nets work on other players here too.</li>
      </ul>`,
  },
  {
    id: 'basics',
    name: '⚙ Basics',
    html: `
      <h3>Scoring</h3>
      <ul>
        <li>Sinking a boat scores points: bigger boats are worth more.</li>
        <li><b>Real vessels</b> (from live AIS data, green on the map) are worth <b>double</b>.</li>
        <li><b>Combo</b>: sink another boat within 9 s and the multiplier climbs by ×0.5 each time, up to ×4.</li>
      </ul>
      <h3>Police heat (Bounty and Free roam)</h3>
      <ul>
        <li>Every boat you sink raises your heat (★ top right). Sinking a police boat raises it twice as much.</li>
        <li>Past 1½ stars, police boats come after you: one per star, up to 4. A police ram does 20 damage.</li>
        <li>Lie low: after about 20 s without sinking anything your heat drops a star, then another every 10 s.</li>
      </ul>
      <h3>Weapons</h3>
      <ul>
        <li><b>Bazooka</b>: 4 rockets, then a 1.8 s reload. Range is only ~150 m, so get close. It homes in a little;
          wind pushes it a little. Hills stop it.</li>
        <li><b>Net</b>: thrown at other surfers, slows them to a third of their speed with no boost for 4 s. 30 s cooldown.</li>
      </ul>
      <h3>Health</h3>
      <ul>
        <li>Crashing into boats hurts you. Out of health and you're washed up: <kbd>R</kbd> to go again
          (Smuggler Run brings you back on its own).</li>
      </ul>
      <h3>Map colours</h3>
      <ul class="legend">
        <li><i style="background:#4ade80"></i>real vessel (live AIS)</li>
        <li><i style="background:#fbbf24"></i>other traffic</li>
        <li><i style="background:#60a5fa"></i>police</li>
        <li><i style="background:#f43f5e"></i>smuggler</li>
      </ul>`,
  },
];

const $ = (id) => document.getElementById(id);
let open = false;
let hooks = {};

function show(id) {
  const tab = TABS.find((t) => t.id === id) || TABS[0];
  for (const b of $('rulestabs').children) b.classList.toggle('sel', b.dataset.tab === tab.id);
  $('rulesbody').innerHTML = tab.html;
  $('rulesbody').scrollTop = 0;
}

/** Wire the overlay up. onOpen/onClose let the game release and re-take the mouse and keys. */
export function initRules({ onOpen, onClose } = {}) {
  hooks = { onOpen, onClose };
  $('rulestabs').innerHTML = TABS.map((t) => `<button class="rtab" data-tab="${t.id}">${t.name}</button>`).join('');
  $('rulestabs').addEventListener('click', (e) => {
    const b = e.target.closest('.rtab');
    if (b) show(b.dataset.tab);
  });
  $('rulesclose').onclick = closeRules;
  $('rules').addEventListener('click', (e) => {
    if (e.target.id === 'rules') closeRules();
  });
}

/** Open on the tab for the given mode id (falls back to the first tab). */
export function openRules(modeId) {
  open = true;
  show(modeId);
  $('rules').classList.remove('hidden');
  hooks.onOpen?.();
}

export function closeRules() {
  if (!open) return;
  open = false;
  $('rules').classList.add('hidden');
  hooks.onClose?.();
}

export const rulesOpen = () => open;
