# DeepSeek 娘 · 独立动作试玩

2026-11-29。模型、贴图与 VRMA 都内嵌在 HTML，可直接用 Chrome 或 Edge 离线打开。用 WASD 或方向键移动，拖动画面转头。[当前试玩](../../tmp/deepseek-greeting/quiet/index.html)。

- 点「点头」「轻摇头」或「嘴角旁思考」播放一次，结束后回到自然待机。可随时点另一个动作或「回到待机」。过渡以当前画面的混合权重为起点，耗时约 0.20 秒。
- 点头和轻摇头维持裙前垂手，面部和头部表达动作。嘴角旁思考沿用轻弯手型和原来的抬手路线。空格可启动已聚焦的动作按钮。
- 走进 2.4 米触发一次抬眼招呼。走出 3.4 米才重新准备。在一次动作或过渡中快速进圈会消费本次靠近，避免待机后补播。手动点选可以接管正在播放的招呼。
- 小屏将按钮放在底部。触屏可点选动作。

## 构建与复验

从 qqmini 根目录运行 PowerShell 7。使用膝位 +4 cm 的工作版 VRM 和本地动作候选，详见角色交接。

```powershell
$motion = Join-Path $env:LOCALAPPDATA 'CharakuruWork/DeepSeek-original-polish-20261129/quiet-greeting'
node "$motion/make-quiet.mjs" nod
node "$motion/make-quiet.mjs" shake
node "$motion/make-quiet.mjs" verify
pwsh -NoProfile -File "$motion/build-room.ps1"
```

正式构建入口为 `node world/rooms/deepseek-greeting/build.mjs KIT MODEL IDLE GREETING OUTPUT NOD SHAKE THINKING`。前三个点选动作需要一起内嵌。既有 `KIT MODEL IDLE GREETING [OUTPUT]` 调用仍可生成独立招呼场。

- `node --test world/rooms/deepseek-greeting/greeting.test.mjs` 检查靠近、停留、离开和快速折返。
- `node scripts/verify/verify-deepseek-actions.mjs` 检查三动作完整播放、腕肘位置、键盘点选、连续切换、手动回到待机、重新靠近和窄屏触控。默认读取 `world/tmp/deepseek-greeting/quiet/`，同目录产出 `actions-proof.json` 和截图。

构建与复验都使用离线页面，无需服务或端口。
