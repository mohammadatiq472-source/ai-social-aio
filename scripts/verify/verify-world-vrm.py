#!/usr/bin/env python3
"""Use the world's installed Playwright to verify the live 小汐 VRM preview."""

import argparse
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
VERIFY = r'''
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { resolveChromium } from './tools/chromium.mjs';

const [baseUrl, gateway, shots] = process.argv.slice(2);
const token = process.env.GW_TOKEN || 'dev-gateway-token';
const auth = { Authorization: 'Bearer ' + token };
const agentId = 'world-vrm-verification';
const reply = '在呀，我在家等你。';
const url = new URL(baseUrl);
const status = await fetch(gateway + '/healthz', {
  headers: auth, signal: AbortSignal.timeout(2500),
}).then(res => res.ok ? res.json() : null).catch(() => null);
const useGateway = status && !status.bridge.connected && !status.agents.count;
if (useGateway) {
  url.searchParams.set('bridge', gateway);
  url.searchParams.set('bridgeToken', token);
} else {
  console.log('SKIP real say: local gateway is unreachable or already in use.');
}
url.searchParams.set('agents', '1');
url.searchParams.set('agentAvatar', 'xiaoxi');
url.searchParams.set('debug', '1');
await mkdir(shots, { recursive: true });
const browser = await chromium.launch({
  executablePath: resolveChromium()?.path,
  args: ['--no-proxy-server', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.findVrmForVerification = () => window.__cityThreeScene?.children.find(node => node.userData.vrmDebug);
  });
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });

  const post = async (operation, data = {}) => {
    const response = await page.request.post(gateway + '/agents/' + operation, {
      headers: auth, data: { agentId, ...data },
    });
    assert(response.ok(), await response.text());
    return response.json();
  };
  let entered;
  if (useGateway) {
    await page.waitForFunction(() => window.__bridgeDebug?.connected(), null, { timeout: 60000 });
    entered = await post('enter', { name: '小汐', x: -2.4, z: -1.5 });
  }

  try {
    await page.waitForFunction(() => window.findVrmForVerification()?.userData.vrmDebug.playingClips().some(clip => clip.startsWith('idle:')),
      null, { timeout: 180000 });
    const first = await page.evaluate(() => {
      const { vrm } = window.findVrmForVerification().userData.vrmDebug;
      return Object.keys(vrm.humanoid.humanBones).flatMap(name => vrm.humanoid.getRawBoneNode(name).quaternion.toArray());
    });
    const differentPose = await page.waitForFunction(initial => {
      const { vrm } = window.findVrmForVerification().userData.vrmDebug;
      const pose = Object.keys(vrm.humanoid.humanBones).flatMap(name => vrm.humanoid.getRawBoneNode(name).quaternion.toArray());
      const delta = Math.max(...initial.map((value, index) => Math.abs(value - pose[index])));
      return delta > 1e-4 ? delta : false;
    }, first, { timeout: 20000 });
    const poseChange = await differentPose.jsonValue();
    const metrics = await page.evaluate(() => {
      const root = window.findVrmForVerification();
      const { vrm, height, loadMs, springChains } = root.userData.vrmDebug;
      const names = Object.keys(vrm.humanoid.humanBones);
      return {
        id: root.name, height, loadMs, springChains,
        springJoints: vrm.springBoneManager?.joints.size ?? 0,
        bodyBones: names.filter(name => !name.endsWith('Eye')).length,
        eyeBones: names.filter(name => name.endsWith('Eye')).length,
        requests: performance.getEntriesByType('resource').filter(entry => entry.name.endsWith('/quiet-model.vrm')).length,
        avatars: window.__cityThreeScene.children.filter(node => node.userData.vrmDebug).length,
        idInstances: window.__cityThreeScene.children.filter(node => node.name === root.name).length,
      };
    });
    assert.equal(metrics.bodyBones, 52);
    assert.equal(metrics.eyeBones, 2);
    assert.equal(metrics.springChains, 15);
    assert(metrics.springJoints > 0);
    assert(metrics.height >= 1.45 && metrics.height <= 1.85);
    assert(poseChange > 1e-4, 'Idle pose did not change');
    assert.equal(metrics.requests, 1);
    assert.equal(metrics.avatars, 1);
    assert.equal(metrics.idInstances, 1);
    if (entered) assert.equal(metrics.id, 'avatar:' + entered.entityId);

    const views = [
      ['01-front-close', 0, 0.95, 0.82],
      ['02-front-full', 0, 2.8, 0.5],
      ['03-back-full', Math.PI, 2.8, 0.5],
      ['04-oblique-full', 0.71, 2.8, 0.5],
      ['05-hands-and-waist', 0.32, 0.91, 0.51],
    ];
    for (const [name, angle, distance, heightRatio] of views) {
      const { png, modelDrawCalls, drawCalls } = await page.evaluate(({ angle, distance, heightRatio }) => {
        const root = window.findVrmForVerification();
        const renderer = window.__cityThreeRenderer;
        const scene = window.__cityThreeScene;
        const camera = window.__cityThreeCamera.clone();
        const yaw = root.rotation.y + angle;
        const target = root.position.clone();
        target.y += root.userData.vrmDebug.height * heightRatio;
        camera.position.set(target.x + Math.sin(yaw) * distance, target.y + distance * 0.06,
          target.z + Math.cos(yaw) * distance);
        camera.lookAt(target);
        const otherAvatars = scene.children.filter(node => node !== root && node.name.startsWith('avatar:'));
        const visibility = otherAvatars.map(node => node.visible);
        const render = () => {
          renderer.info.reset();
          renderer.render(scene, camera);
          return renderer.info.render.calls;
        };
        const rootVisible = root.visible;
        try {
          root.visible = false;
          const hiddenCalls = render();
          root.visible = true;
          const drawCalls = render();
          for (const node of otherAvatars) node.visible = false;
          render();
          return { png: renderer.domElement.toDataURL('image/png').split(',')[1],
            modelDrawCalls: drawCalls - hiddenCalls, drawCalls };
        } finally {
          root.visible = rootVisible;
          otherAvatars.forEach((node, index) => { node.visible = visibility[index]; });
          renderer.info.reset();
        }
      }, { angle, distance, heightRatio });
      await writeFile(join(shots, name + '.png'), Buffer.from(png, 'base64'));
      if (name === '02-front-full') {
        metrics.modelDrawCalls = modelDrawCalls;
        metrics.drawCalls = drawCalls;
      }
    }

    if (useGateway) {
      await page.evaluate(() => {
        const root = window.findVrmForVerification();
        const yaw = root.rotation.y + 0.45;
        window.__cityFlyTo({ x: root.position.x + Math.sin(yaw) * 2.8, y: root.position.y + 2.05,
          z: root.position.z + Math.cos(yaw) * 2.8, yaw, pitch: -0.29 });
      });
      await post('say', { text: reply });
      await page.locator('.world-bubble').filter({ hasText: reply }).waitFor({ state: 'visible', timeout: 8000 });
      metrics.bubbleGapM = await page.evaluate(text => {
        const root = window.findVrmForVerification();
        const head = root.userData.vrmDebug.vrm.humanoid.getRawBoneNode('head');
        const bubble = root.getObjectByName('vrm-hud-anchor').children.find(node => node.element?.textContent === text);
        return bubble.getWorldPosition(root.position.clone()).y - head.getWorldPosition(root.position.clone()).y;
      }, reply);
      assert(metrics.bubbleGapM >= 0.1 && metrics.bubbleGapM <= 0.5, 'Bubble misses the animated head');
      await page.screenshot({ path: join(shots, '06-gateway-say.png') });
    }
    assert.deepEqual(errors, []);
    const report = JSON.stringify({ ...metrics, poseChange, pageErrors: errors.length }, null, 2);
    await writeFile(join(shots, 'verification.json'), report + '\n', 'utf8');
    console.log(report);
    console.log('PASS VRM avatar and Idle VRMA. Screenshots: ' + shots);
  } finally {
    if (entered) await post('leave');
  }
} finally {
  await browser.close();
}
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5200/')
    parser.add_argument('--gateway', default='http://127.0.0.1:3100')
    parser.add_argument('--shots', type=Path, default=ROOT / 'tmp' / 'shots-world-vrm')
    args = parser.parse_args()
    result = subprocess.run(
        ['node', '--input-type=module', '-', args.url, args.gateway, str(args.shots.resolve())],
        input=VERIFY, encoding='utf-8', cwd=ROOT / 'world', check=False,
    )
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
