# 玩具仓库夜赛 / Toy Warehouse Night Race

在 PressMake 选择「新建游戏项目 → Three.js 3D → 玩具仓库夜赛」。每次创建都会得到独立源码和素材副本，不需要 Voxa 登录、网络或 API Key。键盘方向键转向/油门/刹车，空格或 Shift 漂移；触屏有独立油门、方向和漂移按键。松开成功的漂移获得加速，按顺序过检查点后按冲线顺序结算。

- src/race.ts：赛道节点、车阵、四车物理与电脑对手。可见路面、物理边界和分段进度取自同一条闭合样条。
- src/art.ts：仓库美术，适合独立更换主题而不动规则和镜头。
- src/appearance.ts：可选的玩家车身、车手和座位挂点；默认采用入库的 PressMake 原创资产。要换车手，核对正面、坐姿和追尾摄像头。
- src/main.ts：只将固定步物理快照插值用于表现，不把插值结果写回物理、碰撞或比赛。
- src/assets.manifest.json：独立记录车手/车身及资产出处。夜城 HDR 来源及许可见 PressMake Art Kit 对应条目。
