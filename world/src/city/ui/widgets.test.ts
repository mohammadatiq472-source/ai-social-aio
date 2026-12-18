import { describe, expect, it } from 'vitest';
import { WIDGET_WHERE_RADIUS, tripText, whereText } from './widgets';

const at = (x: number, z: number) => ({ x, z });

describe('tripText', () => {
  it('没有航点 → 还没有目的地', () => {
    expect(tripText(null, at(0, 0))).toBe('还没有目的地');
  });

  it('12m 内算已到达（严格小于 12）', () => {
    expect(tripText({ x: 0, z: 0, label: '平安金融中心' }, at(11.9, 0))).toBe('已到达 平安金融中心');
    expect(tripText({ x: 0, z: 0, label: '平安金融中心' }, at(0, 0))).toBe('已到达 平安金融中心');
  });

  it('正好 12m 及更远：显示名字与距离', () => {
    expect(tripText({ x: 0, z: 0, label: '目的地' }, at(12, 0))).toBe('目的地 · 12 m');
    expect(tripText({ x: 0, z: 0, label: '目的地' }, at(0, 48))).toBe('目的地 · 48 m');
  });

  it('m → km 的边界在 950m（与 phone.ts formatDistance 同式：950/1000 二进制是 0.9499…，四舍五入到 0.9）', () => {
    expect(tripText({ x: 0, z: 0, label: '远处' }, at(949, 0))).toBe('远处 · 949 m');
    expect(tripText({ x: 0, z: 0, label: '远处' }, at(950, 0))).toBe('远处 · 0.9 km');
    expect(tripText({ x: 0, z: 0, label: '远处' }, at(2345, 0))).toBe('远处 · 2.3 km');
  });

  it('距离用斜边：3-4-5 直角三角形', () => {
    expect(tripText({ x: 0, z: 0, label: '斜' }, at(30, 40))).toBe('斜 · 50 m');
  });
});

describe('whereText', () => {
  const landmarks = [
    { name: '平安金融中心', x: 0, z: 0 },
    { name: '卓越世纪中心', x: 300, z: 0 },
  ];

  it('最近的地标（半径内）', () => {
    expect(whereText(landmarks, at(10, 10))).toBe('平安金融中心');
    expect(whereText(landmarks, at(280, 0))).toBe('卓越世纪中心');
  });

  it('半径是严格小于 260：正好 260 算街上', () => {
    expect(whereText(landmarks, at(0, WIDGET_WHERE_RADIUS - 1))).toBe('平安金融中心');
    expect(whereText([{ name: 'A', x: 0, z: 0 }], at(0, 260))).toBe('街上');
  });

  it('没有地标或全在半径外 → 街上', () => {
    expect(whereText([], at(0, 0))).toBe('街上');
    expect(whereText(landmarks, at(-2000, -2000))).toBe('街上');
  });

  it('半径可覆盖（传小半径时更早变街上）', () => {
    expect(whereText([{ name: 'A', x: 0, z: 0 }], at(50, 0), 40)).toBe('街上');
    expect(whereText([{ name: 'A', x: 0, z: 0 }], at(30, 0), 40)).toBe('A');
  });
});