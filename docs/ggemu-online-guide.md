# GGEMU 联机对战说明

本项目在 GGEMU（ggemu.com）页面里运行时，用 **GGEMU 房间 + WebRTC** 联机，不需要任何服务器。直接打开本站（不在 GGEMU 的 iframe 里）时，联机界面和原版完全一样。

## 原理

原版无名杀联机：房主在 Node/Electron 里开一个 WebSocket 服务器（`game.createServer`，端口 8080），其他玩家用浏览器的 WebSocket 连进去（`game.connect`）。浏览器里开不了服务器，所以在 GGEMU 页面里只替换了两处，无名杀自己的联机逻辑（`lib.message.server` / `lib.message.client`、`lib.init.connection`、重连、观战）一行没改：

- **房主**：`game.createServer` 改为调用 `GGEMU.room.host()` 开一个 GGEMU 房间。每个连进来的玩家是一条 WebRTC 数据通道，包装成和 node `ws` 一样的对象（`on` / `send` / `close`）交给 `lib.init.connection`。
- **玩家**：`game.connect("ggemu-room:<房间号>")` 不建 WebSocket，而是加入 GGEMU 房间、和房主建一条 WebRTC 数据通道，包装成浏览器 `WebSocket` 的样子（`onopen` / `onmessage` / `onclose` / `send` / `close`）赋给 `game.ws`。

GGEMU 负责：房间列表（GGEMU 大厅 `/lobby` 和游戏内列表）、WebRTC 信令转发、TURN 中继、房间密码、玩家身份（登录用户或游客）。游戏数据只在玩家之间直连传输（连不通时走 TURN 中继）。

```
房主浏览器 ── 无名杀「服务器」逻辑（原版）
   │  ▲  每个玩家一条有序可靠的 RTCDataChannel（label: noname）
   ▼  │
玩家浏览器 ── 无名杀「客户端」逻辑（原版）

GGEMU 页面（宿主）：GGEMU.room（开房、加入、信令、TURN、密码、大厅）
```

## 改动的文件

| 文件 | 改动 |
|---|---|
| `noname/util/ggemuRoom.js` | 新文件。全部 GGEMU 联机逻辑：加载 GGEMU SDK、开房、加入、数据通道、房间列表界面、大厅链接自动加入、GGEMU 昵称 |
| `noname/init/onload.js` | 启动时调用 `installGgemuRooms()`；开局模式选择画面期间收到大厅链接时，自动选「联机」 |
| `mode/connect.js` | 在 GGEMU 页面里显示「联机房间」面板，代替原来的地址输入；加入房间时一律用隔离沙盒 |
| `game/game.js` | 嵌在 iframe 里注册 serviceWorker 失败时不再中止加载（见下文） |

只有在 GGEMU 的 iframe 里（`window.parent !== window`）才会启用，`installGgemuRooms()` 在其它情况下什么都不做。

## 玩家流程

### 开房（房主）

1. 进入「联机」模式，点「创建房间」。
2. 打开的是原版联机模式选择，选好模式和设置后点「启」。
3. 弹出房间密码输入框（游戏自己的输入框），留空或取消就是公开房间。
4. 进入原版的等待界面，地址栏位置显示「GGEMU 房间」。好友可以从 GGEMU 大厅或游戏内房间列表加入。
5. 人齐后点「开始游戏」。

### 加入（玩家）

- **从 GGEMU 大厅**：点房间的 Join，打开 `游戏页?h5room=<房间号>&autoplay=1`，游戏自动启动、跳过开局模式选择，直接加入房间。
- **从游戏内**：进入「联机」模式，面板里列出所有房间（带密码的显示 🔒，房主所在国家显示国旗），点「加入」。
- 带密码的房间由 GGEMU 页面弹出密码框；在大厅里已经输过密码的不会再问。

### 玩家名

联机时玩家名用 GGEMU 昵称（登录用户的昵称，游客为 `Guest-XXXX`），代替无名杀设置里的「联机昵称」：开房或加入房间时 GGEMU 返回 `self.displayName`，`installGgemuRooms()` 改写了 `get.connectNickname()`，有 GGEMU 昵称时优先用它（截取前 12 个字符，和无名杀的上限一致）。房主的座位在开房前已经显示，拿到昵称后会刷新并通知已进来的玩家。

### 联机头像

「联机头像」设置新增「随机」并设为默认（`game/config.js` 和 `lib.mode.connect` 里的 `connect_avatar` 默认值改为 `random`，选项列表第一项在 `noname/init/onload.js` 加入）。所有发送头像的地方改为调用新增的 `get.connectAvatar()`（`noname/get/index.js`）：设置是「随机」或选的武将不存在时，本次运行随机挑一个武将（排除隐藏/BOSS 武将），之后一直用它，重连也不变；手动选过武将的玩家照旧用自己选的。这一项对普通 IP 联机同样生效。

### 去掉的联机设置

GGEMU 里从「设置 → 开始 → 联机」删掉了用不上的六项：联机大厅、联机大厅按钮、读取邀请链接、使用WSS协议（这四项只对 IP 联机/官方联机大厅有用），以及重置受信任的服务器列表（GGEMU 里加入房间一律走沙盒，不会询问是否信任服务器），还有联机昵称（GGEMU 里一律用 GGEMU 昵称）（`installGgemuRooms()` 里从 `lib.mode.connect.config` 删除，不在 GGEMU 里时照旧显示）。

### 房间名与按钮

等待界面顶部的房间名用模式名（如「八人身份」，有密码时加 🔒），和房间列表一致；房主改房间设置后每 2 秒同步一次，新进来的玩家通过 `game.ip` 拿到。原版的「分享房间」按钮在 GGEMU 里隐藏，所以「开始游戏 / 退出联机」改为水平居中（注入的 CSS 覆盖了 `.connectbutton1` 的 `left`）。

### 房间状态（大厅里看到的）

- 标题：`<模式名> · 等待中` / `<模式名> · 游戏中`，例如「八人身份 · 等待中」。
- 人数：等待阶段按实际真人数上报；开局后无名杀不再接受新玩家（只能观战），所以报成满员，大厅显示「已满」。
- 人数上限跟随当前模式的人数（`lib.configOL.number`），房主改了房间设置会同步更新。
- 每 2 秒检查一次，有变化才上报（`RoomHost.syncSeats`）。

### 掉线与离开

- **玩家掉线或刷新**：重新加入同一个房间（大厅链接或房间列表），无名杀用原版的重连机制回到对局。GGEMU 允许曾经加入过的玩家重回已满的房间，所以开局后也能重连。
- **房主离开或刷新**：GGEMU 关闭房间，所有玩家回到联机房间界面。
- 房主页面在后台时，只要它和 GGEMU 的事件连接还开着，房间就不会过期。

## 安全

- 无名杀联机时房主会把要执行的代码发给玩家。原版连接服务器前会问「是否信任来自服务器的代码」。GGEMU 房间的房主通常是陌生玩家，所以**加入 GGEMU 房间时不再询问，一律在隔离沙盒里运行房主的代码**（`mode/connect.js` 里调用不带地址的 `game.requireSandboxOn()`）。
- 房主自己开房走原版流程（同样调用 `game.requireSandboxOn()`）。
- 原版「检查扩展」「检查版本」等房间规则照常生效。

## 隐私模式 / Safari 与 serviceWorker

无名杀启动时会注册 serviceWorker，它只用来在浏览器里即时编译 `.ts` / `.vue` 文件。在 GGEMU 的 iframe 里属于第三方页面，隐私模式、Safari、屏蔽第三方 Cookie 的浏览器不允许注册，原版会提示「serviceWorker加载失败」并停止加载。

`game/game.js` 改为：**在 iframe 里注册失败时只在控制台警告，继续加载游戏**。游戏本体都是 `.js`，不受影响；依赖 `.ts` 的第三方扩展在这种情况下可能用不了。直接打开本站时仍是原来的行为。

## 在 GGEMU 页面里隐藏的原版功能

在 GGEMU 页面里这些依赖 WebSocket 服务器或 IP 地址的功能用不上，不显示：

- 输入联机地址、「连接」按钮、「联机大厅」、「最近连接」
- 剪贴板邀请链接（会弹出阻塞页面的确认框）
- 等待界面的「分享房间」（复制的是 IP 地址）

## 依赖的 GGEMU 能力

GGEMU SDK `0.2.0` 起的 `GGEMU.room` 接口（完整文档见 GGEMU 仓库 `apps/sdk-example/SDK-README.md` 第 15 节）：

| 用到的接口 | 用途 |
|---|---|
| `room.host({ maxSeats, meta, password })` | 开房 |
| `room.join(roomId)` / `room.getJoinTarget()` / 事件 `ggemu:room-join` | 加入、大厅链接 |
| `room.list()` | 游戏内房间列表 |
| `room.update({ maxSeats, occupied, meta })` | 上报人数、上限和标题 |
| `room.getIceServers()` | TURN 中继 |
| `room.signal()` / 事件 `ggemu:room-signal` | WebRTC 信令 |
| 事件 `ggemu:room-peer-left` / `ggemu:room-closed` | 玩家离开、房间关闭 |
| `room.leave()` / `room.close()` | 离开、关房 |

SDK 默认从 `https://ggemu.com/api/ggemu-sdk.js` 加载，可以用地址参数 `?ggemu_sdk_url=` 换成别的地址（本地联调用）。

## 本地联调

1. 启动 GGEMU 开发服务器（`http://localhost:3000`）和本项目（例如 `npx wrangler dev`）。
2. 在 GGEMU 后台把测试游戏的地址改成本项目的本地地址；需要用本地 SDK 时加上 `?ggemu_sdk_url=http://localhost:3000/api/ggemu-sdk.js`。
3. 房主用登录状态的 `localhost:3000` 打开测试游戏。
4. 玩家用 `127.0.0.1:3000` 打开（和 localhost 不共享 Cookie，就是游客身份），或者用另一个浏览器 / 隐私窗口。
5. 测试顺序：开房 → 大厅 / 游戏内列表能看到 → 加入 → 开始游戏 → 出牌同步 → 玩家刷新后重连 → 房主离开后玩家回到房间列表。

内置在 Claude 桌面 App 里的浏览器面板不支持 serviceWorker，不适合测本项目。

## 已知限制

- **房主不要切到后台**：无名杀靠计时器驱动，房主页面在后台时浏览器会把计时器限制到约每秒一次，整局都会变慢（房间不会因此消失）。
- **不支持直播**：无名杀基于 DOM 渲染，联机不依赖直播；房间满员时大厅显示「已满」而不是「观战」。
- GGEMU 的房间存在服务器内存里，GGEMU 重启时所有房间消失。
- 更新 GGEMU SDK 后，玩家浏览器可能缓存旧版 SDK（Cloudflare 浏览器缓存 TTL 覆盖成了 4 小时），游戏内列表会提示「GGEMU SDK 版本过旧」。
