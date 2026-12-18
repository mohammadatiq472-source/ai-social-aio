import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AnimationClip, AnimationMixer, LoopOnce, Object3D, NumberKeyframeTrack } from 'three';
import { createProximityGreeting, ENTER_DISTANCE, RESET_DISTANCE } from './greeting.mjs';

function fixture() {
  const actor = new Object3D();
  const mixer = new AnimationMixer(actor);
  const idle = mixer.clipAction(new AnimationClip('idle', 2, [
    new NumberKeyframeTrack('.position[y]', [0, 1, 2], [0, .05, 0]),
  ]));
  const wave = mixer.clipAction(new AnimationClip('wave', 7.5, [
    new NumberKeyframeTrack('.position[y]', [0, 2, 7.5], [0, 1, 0]),
  ])).setLoop(LoopOnce, 1);
  wave.clampWhenFinished = true;
  const trigger = createProximityGreeting(mixer, idle, wave);
  const step = (distance, steps = 1) => {
    for (let n = 0; n < steps; n++) {
      trigger.update(distance);
      mixer.update(1 / 60);
    }
    return trigger.snapshot();
  };
  return { step, actor, idle, wave };
}

describe('one greeting per approach', () => {
  it('plays the full greeting and stays in moving idle until the player leaves', () => {
    const {step, actor, wave, idle} = fixture();
    const near = ENTER_DISTANCE - .1;
    assert.equal(step(near, 120).phase, 'greeting');
    assert.ok(actor.position.y > .9);
    assert.equal(step(near, 330).phase, 'greeting');
    assert.equal(step(near, 2).phase, 'returning');
    assert.deepEqual(step(near, 20), {phase:'idle', armed:false, count:1});
    const idleTime = idle.time;
    assert.deepEqual(step(near, 720), {phase:'idle', armed:false, count:1});
    assert.equal(step(near, 60).count, 1);
    assert.ok(Math.abs(idle.time - idleTime) > .1);
    assert.equal(wave.isRunning(), false);
  });

  it('ignores movement back and forth across the inner line, then re-arms outside the outer line', () => {
    const {step} = fixture();
    assert.equal(step(ENTER_DISTANCE, 520).count, 1);
    for (let repeat = 0; repeat < 5; repeat++) {
      assert.equal(step(ENTER_DISTANCE + .1, 2).armed, false);
      assert.equal(step(ENTER_DISTANCE - .1, 2).count, 1);
    }
    assert.equal(step(RESET_DISTANCE).armed, true);
    assert.deepEqual(step(ENTER_DISTANCE), {phase:'greeting', armed:false, count:2});
  });

  it('finishes a greeting across rapid re-entry without queuing a second wave', () => {
    const {step} = fixture();
    assert.equal(step(ENTER_DISTANCE).count, 1);
    assert.equal(step(RESET_DISTANCE).armed, true);
    assert.deepEqual(step(ENTER_DISTANCE, 600), {phase:'idle', armed:false, count:1});
    step(RESET_DISTANCE);
    assert.equal(step(ENTER_DISTANCE).count, 2);
  });
});
