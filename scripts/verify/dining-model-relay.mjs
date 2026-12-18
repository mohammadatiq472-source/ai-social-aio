import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Connects an isolated browser test to a real model worker, through checked request files.
 *  The relay never chooses an action or accepts a source of room authority. */
export async function createDiningModelRelay({ directory, token, model }) {
  await mkdir(directory, { recursive: true });
  const run = randomUUID();
  let sequence = 0;
  const expected = Buffer.from('Bearer ' + token);

  function send(response, status, value) {
    return response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify(value));
  }

  return async function modelRelay(request, response) {
    const header = Buffer.from(request.headers.authorization ?? '');
    if (request.method !== 'POST' || header.length !== expected.length || !timingSafeEqual(header, expected)) {
      return send(response, 401, { error: 'unauthorized' });
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 65_536) return send(response, 413, { error: 'request_too_large' });
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = body.messages?.find((message) => message.role === 'user')?.content;
    if (body.model !== model || typeof prompt !== 'string') return send(response, 400, { error: 'invalid_request' });
    const room = JSON.parse(prompt);
    const perception = room.perception;
    if (perception?.scene !== 'residential-dining' || !Array.isArray(perception.interactables)) {
      return send(response, 400, { error: 'invalid_perception' });
    }
    const id = `${run}-${String(++sequence).padStart(3, '0')}`;
    const receipt = room.last_receipt ?? room.memory?.last_receipt;
    const actorId = perception.entity_id ?? perception.actorId;
    const controllerFormat = Boolean(room.memory);
    const input = {
      request_id: id, model,
      instruction: '根据餐区实体的最新观察和上次回执，只选择一个 approach 或 sit，或在已坐好时返回 done:true。',
      task: room.memory?.goal?.kind ?? 'seat',
      self: {
        id: actorId, phase: perception.self?.phase, seat: perception.self?.current_seat_id,
        position: perception.self?.position,
      },
      seats: perception.interactables.filter((item) => item.kind === 'seat').map((item) => ({
        id: item.id, actions: item.actions, distance_m: item.distance_m ?? item.distance,
        occupancy: item.occupancy ?? (item.occupied ? 'occupied' : 'free'),
        occupied_by_self: (item.occupied_by ?? item.holder_id) === actorId,
      })),
      last_receipt: receipt ? {
        action: receipt.action, target_id: receipt.target_id, ok: receipt.ok, reason: receipt.reason,
      } : null,
    };
    await writeFile(path.join(directory, id + '.request.json'), JSON.stringify(input, null, 2), { flag: 'wx' });
    console.log('模型现场决策请求', id);
    const deadline = Date.now() + 40_000;
    while (!response.destroyed && Date.now() < deadline) {
      try {
        const reply = JSON.parse(await readFile(path.join(directory, id + '.decision.json'), 'utf8'));
        const value = reply?.decision;
        if (reply?.request_id !== id || reply?.model !== model ||
            !(value?.done === true || (['approach', 'sit'].includes(value?.action) && input.seats.some((seat) => seat.id === value.target_id)))) {
          return send(response, 422, { error: 'invalid_model_decision' });
        }
        const decision = !controllerFormat || value.done === true ? value
          : { action: { action: value.action, target_id: value.target_id } };
        return send(response, 200, { id, model, choices: [{ message: { content: JSON.stringify(decision) } }] });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(200);
    }
    if (!response.destroyed) send(response, 504, { error: 'model_worker_timeout' });
  };
}
