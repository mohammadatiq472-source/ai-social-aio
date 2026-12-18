// Wide enough to stop a player hovering at the approach line from rearming the greeting.
export const ENTER_DISTANCE = 2.4;
export const RESET_DISTANCE = 3.4;
const FADE_SECONDS = 0.2;

export function createProximityGreeting(mixer, idle, greeting, manual = {}) {
  const actions = { greeting, ...manual, idle };
  let armed = true;
  let phase = 'idle';
  let count = 0;
  let target = idle;
  let transition = null;
  idle.reset().play();

  function switchTo(action, nextPhase) {
    const startingWeights = new Map(Object.values(actions)
      .filter(candidate => candidate.isScheduled())
      .map(candidate => [candidate, candidate.getEffectiveWeight()]));
    if (!action.isScheduled() || action.paused || startingWeights.get(action) === 0) {
      action.reset().setEffectiveWeight(startingWeights.get(action) ?? 0).play();
    }
    startingWeights.set(action, startingWeights.get(action) ?? 0);
    // Retarget from the actual blend if a button is clicked during a fade.
    target = action;
    phase = nextPhase;
    transition = { startingWeights, startedAt: mixer.time };
  }

  function advanceTransition() {
    if (!transition) return;
    const amount = Math.min(1, (mixer.time - transition.startedAt) / FADE_SECONDS);
    for (const [action, start] of transition.startingWeights) {
      const end = Number(action === target);
      if (amount === 1 && end === 0) action.stop();
      else action.setEffectiveWeight(start + (end - start) * amount);
    }
    if (amount < 1) return;
    transition = null;
    if (target === idle) phase = 'idle';
  }

  function finished({ action }) {
    if (action === target) switchTo(idle, 'returning');
  }
  mixer.addEventListener('finished', finished);

  return {
    play(name) {
      if (!Object.hasOwn(manual, name) && name !== 'idle') return;
      const action = actions[name];
      if (action !== target) switchTo(action, name === 'idle' ? 'returning' : name);
    },
    update(distance) {
      advanceTransition();
      if (distance >= RESET_DISTANCE) armed = true;
      if (distance > ENTER_DISTANCE || !armed) return;
      armed = false;
      // A new visit during a greeting is consumed without stacking or queuing gestures.
      if (phase !== 'idle') return;
      switchTo(greeting, 'greeting');
      count++;
    },
    snapshot: () => ({ armed, phase, count }),
    dispose: () => mixer.removeEventListener('finished', finished),
  };
}
