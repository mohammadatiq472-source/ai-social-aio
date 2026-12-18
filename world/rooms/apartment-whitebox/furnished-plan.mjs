export const additionalFurniture = [
  ['living-window-plant', 11.14, 0.42, 0.54, 0.54, 1.01, 'plant'],
  ['entry-greenery', 9.38, 11.77, 0.34, 0.34, 0.65, 'plant'],
  ['study-greenery', 16.35, 13.06, 0.31, 0.31, 0.58, 'plant'],
  ['kitchen-stool-a', 15.23, 6.49, 0.42, 0.42, 0.68, 'stool'],
  ['kitchen-stool-b', 16.58, 6.49, 0.42, 0.42, 0.68, 'stool'],
  ['gym-weight-rack', 13.4, 13.08, 0.98, 0.34, 0.49, 'rack'],
];

export const furnishedRooms = {
  elevator: { note: '暖灰石材、深色电梯门、墙洗灯，向前通过入户门。' },
  entry: { note: '一整排木饰面鞋柜，留钥匙和包的台面，配镜子与一盆绿植。' },
  living: { note: '浅燕麦色三人沙发、石面茶几、木框皮椅、胡桃木电视柜和窗边绿植。', view: [11.13, 5.21, 0.52, -0.19] },
  dining: { note: '四人餐桌配软包椅、餐具和三头吊灯，餐桌靠窗。', view: [13.31, 3.37, -0.62, -0.17] },
  kitchen: { note: '石面岛台配两张吧凳，墙边有水槽、灶台、烤箱和木饰面收纳。', view: [13.35, 6.42, -0.98, -0.16] },
  corridor: { note: '暖木地板连到客厅，两侧房间靠壁灯和画框定位。' },
  primary: { note: '软包大床、双床头柜、暖光台灯和到顶衣柜，床侧留通道。', view: [4.7, 3.2, 0.66, -0.19] },
  ensuite: { note: '独立椭圆浴缸、双台盆镜柜和步入式玻璃淋浴。', view: [2.48, 5.38, 2.88, -0.19] },
  'bed-a': { note: '鼠尾草绿床品、阅读灯和橡木收纳，给客卧留一处放书的窗边。', view: [2.35, 10.0, 2.66, -0.18] },
  'bed-b': { note: '雾蓝床品、浅木衣柜、床头壁灯和挂画。', view: [5.8, 10.0, 2.66, -0.18] },
  'bath-a': { note: '石面单台盆、镜子、坐便及带玻璃隔断的淋浴区。', view: [10.78, 10.1, 3.14, -0.19] },
  gym: { note: '跑步机、训练凳、哑铃架和全身镜，训练区铺哑光橡胶。', view: [13.4, 10.0, 3.05, -0.19] },
  study: { note: '4 米胡桃木双工位桌、两套屏幕和任务灯、书架及窗边绿植。', view: [15.15, 11.3, -1.57, -0.23] },
};

export const furnishedCollisions = additionalFurniture.map((item) => item.slice(1, 5));
