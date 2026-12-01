// 无名杀 GGEMU 联机：用 GGEMU 房间（GGEMU.room，数据模式）+ WebRTC 代替 WebSocket 服务器。
//
// 原版联机由房主在 Node/Electron 里开一个 ws 服务器（game.createServer），其他人用 WebSocket
// 连进来（game.connect）。浏览器里没有服务器，所以在 GGEMU 页面里：
// - 房主：game.createServer 改为开一个 GGEMU 房间；每个连进来的玩家是一条 WebRTC 数据通道，
//   包装成和 node ws 一样的对象交给 lib.init.connection，后面的游戏逻辑完全不变。
// - 玩家：game.connect("ggemu-room:<房间号>") 用一条到房主的数据通道冒充浏览器 WebSocket。
// GGEMU 负责大厅、信令、TURN 中继和房间密码。只在 GGEMU 页面（iframe）里启用。
//
// 信令约定（和 GGEMU SDK 示例一致）：玩家先给房主发 offer，房主收到后再建自己这一端。
//   { kind: "offer" | "answer", sdp }   { kind: "ice", candidate }

import security from "./security.js";

const SDK_URL = new URLSearchParams(location.search).get("ggemu_sdk_url") || "https://ggemu.com/api/ggemu-sdk.js";
export const ROOM_ADDRESS_PREFIX = "ggemu-room:";
const CHANNEL_LABEL = "noname";
// 无名杀的消息是 JSON 字符串，重连时的整局状态可能很大。按字符切片，留足 UTF-8 余量（Safari 单条上限 64KB）。
const CHUNK_CHARS = 16000;
const CHUNK_MARK = "\u0001";
const CONNECT_TIMEOUT_MS = 20000;
const SEAT_SYNC_MS = 2000;
const PENDING_JOIN_KEY = "noname_ggemu_pending_join";

let env = null; // { lib, game, ui, get, _status }
let sdkPromise = null;
let joinStarted = false;
// 联机时的玩家名用 GGEMU 昵称（开房 / 加入房间后由 GGEMU 返回），代替无名杀设置里的联机昵称
let ggemuNickname = "";
let lastError = "";

function inGgemuFrame() {
	return typeof window !== "undefined" && window.parent !== window;
}

function sdk() {
	return window.GGEMU && window.GGEMU.room ? window.GGEMU : null;
}

function loadSdk() {
	if (!inGgemuFrame()) {
		return Promise.resolve(null);
	}
	if (!sdkPromise) {
		sdkPromise = new Promise(resolve => {
			const ready = () => {
				const api = window.GGEMU;
				if (!api) {
					resolve(null);
					return;
				}
				try {
					if (!api.getState?.().initialized) {
						api.init?.({});
					}
				} catch (error) {
					console.warn("[ggemu-room] init", error);
				}
				resolve(api.room ? api : null);
			};
			if (window.GGEMU) {
				ready();
				return;
			}
			const script = document.createElement("script");
			script.src = SDK_URL;
			script.async = true;
			script.onload = ready;
			script.onerror = () => resolve(null);
			document.head.appendChild(script);
		});
	}
	return sdkPromise;
}

function listen(event, handler) {
	const api = window.GGEMU;
	api?.on?.(event, handler);
	return () => api?.off?.(event, handler);
}

function useGgemuNickname(info) {
	const name = String(info?.self?.displayName || "").trim();
	if (name) {
		ggemuNickname = name.slice(0, 12); // 和无名杀昵称的长度上限一致
	}
}

// ---- 数据通道上的消息分片 ---------------------------------------------------------------

function sendText(channel, text) {
	if (!channel || channel.readyState !== "open") {
		return false;
	}
	if (text.length <= CHUNK_CHARS) {
		channel.send(text);
		return true;
	}
	const id = Math.random().toString(36).slice(2, 10);
	const total = Math.ceil(text.length / CHUNK_CHARS);
	for (let index = 0; index < total; index++) {
		channel.send(`${CHUNK_MARK}${id}:${index}:${total}:${text.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS)}`);
	}
	return true;
}

function createReceiver(onText) {
	const partial = new Map();
	return event => {
		const data = event.data;
		if (typeof data !== "string") {
			return;
		}
		if (!data.startsWith(CHUNK_MARK)) {
			onText(data);
			return;
		}
		const [id, index, total] = data.slice(1).split(":", 3);
		const body = data.slice(1 + id.length + index.length + total.length + 3);
		const parts = partial.get(id) || [];
		parts[Number(index)] = body;
		partial.set(id, parts);
		if (parts.filter(part => part !== undefined).length === Number(total)) {
			partial.delete(id);
			onText(parts.join(""));
		}
	};
}

function forwardIce(pc, peerId) {
	pc.onicecandidate = event => {
		if (event.candidate) {
			sdk()?.room.signal(peerId, { kind: "ice", candidate: event.candidate.toJSON() }).catch(() => {});
		}
	};
}

// ---- 房主：GGEMU 房间 + 每个玩家一条数据通道 ---------------------------------------------

/** 和 node 的 ws 一样的接口（on/send/close），交给 lib.init.connection。 */
class PeerSocket {
	constructor(peerId, pc, channel, onClosed) {
		this.peerId = peerId;
		this.pc = pc;
		this.channel = channel;
		this.handlers = { message: [], close: [] };
		this.closed = false;
		this.onClosed = onClosed;
		channel.onmessage = createReceiver(text => this.handlers.message.forEach(handler => handler(text)));
		channel.onclose = () => this.close();
	}

	on(type, handler) {
		(this.handlers[type] || (this.handlers[type] = [])).push(handler);
	}

	send(text) {
		if (!sendText(this.channel, String(text))) {
			throw new Error("peer channel is not open");
		}
	}

	close() {
		if (this.closed) {
			return;
		}
		this.closed = true;
		try {
			this.pc.close();
		} catch (error) {}
		this.handlers.close.forEach(handler => handler());
		this.onClosed?.(this);
	}
}

class RoomHost {
	constructor(info, iceServers) {
		this.info = info;
		this.iceServers = iceServers;
		this.peers = new Map(); // peerId -> { pc, socket }
		this.lastSync = "";
		this.unsubscribe = [
			listen("ggemu:room-signal", event => {
				if (event.roomId === info.roomId) {
					this.handleSignal(event).catch(error => console.warn("[ggemu-room] signal", error));
				}
			}),
			listen("ggemu:room-peer-left", event => {
				if (event.roomId === info.roomId) {
					this.drop(event.peerId);
				}
			}),
		];
		this.syncTimer = setInterval(() => this.syncSeats(), SEAT_SYNC_MS);
		this.syncSeats();
	}

	async handleSignal({ fromPeerId, payload }) {
		if (!payload) {
			return;
		}
		if (payload.kind === "offer") {
			this.drop(fromPeerId); // 同一玩家重新连接
			const pc = new RTCPeerConnection({ iceServers: this.iceServers });
			const entry = { pc, socket: null };
			this.peers.set(fromPeerId, entry);
			forwardIce(pc, fromPeerId);
			pc.ondatachannel = event => {
				if (event.channel.label !== CHANNEL_LABEL) {
					return;
				}
				const channel = event.channel;
				const accept = () => {
					entry.socket = new PeerSocket(fromPeerId, pc, channel, () => this.peers.delete(fromPeerId));
					env.lib.init.connection(entry.socket);
				};
				if (channel.readyState === "open") {
					accept();
				} else {
					channel.onopen = accept;
				}
			};
			pc.onconnectionstatechange = () => {
				if (pc.connectionState === "failed" || pc.connectionState === "closed") {
					this.drop(fromPeerId);
				}
			};
			await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
			await pc.setLocalDescription(await pc.createAnswer());
			await sdk().room.signal(fromPeerId, { kind: "answer", sdp: pc.localDescription.sdp });
		} else if (payload.kind === "ice") {
			await this.peers.get(fromPeerId)?.pc.addIceCandidate(payload.candidate).catch(() => {});
		}
	}

	drop(peerId) {
		const entry = this.peers.get(peerId);
		if (!entry) {
			return;
		}
		this.peers.delete(peerId);
		if (entry.socket) {
			entry.socket.close();
		} else {
			entry.pc.close();
		}
	}

	// 大厅里的人数只算真人。开局后无名杀不再接受新玩家（只能观战），所以报成满员；
	// 断线的老玩家仍可回来重连（GGEMU 允许房间成员重回已满的房间）。
	syncSeats() {
		const { lib, get, _status } = env;
		const seats = Math.min(32, Math.max(2, parseInt(lib.configOL.number || lib.configOL.player_number) || 8));
		const started = !_status.waitingForPlayer;
		const players = 1 + lib.node.clients.filter(client => !client.closed && !lib.node.observing.includes(client)).length;
		const count = started ? seats : Math.min(seats, players);
		const modeName = roomTitle();
		if (!started) {
			// 房主改了房间设置（模式、人数）后，房间名跟着变；新进来的玩家从 game.ip 拿到房间名
			setRoomTitle(modeName + (this.locked ? " 🔒" : ""));
		}
		const label = [modeName, started ? "游戏中" : "等待中"].filter(Boolean).join(" · ");
		const signature = `${seats}|${count}|${label}`;
		if (signature === this.lastSync) {
			return;
		}
		this.lastSync = signature;
		sdk()
			?.room.update({
				maxSeats: seats,
				occupied: Array.from({ length: count }, (_, seat) => seat),
				meta: { label },
			})
			.catch(error => {
				this.lastSync = "";
				console.warn("[ggemu-room] update", error);
			});
	}
}

// 房间名用模式名（例如「八人身份」），和原版联机房间、GGEMU 房间列表里显示的一致。
// 开房那一刻 lib.configOL.number 可能还没填，按 player_number 补上。
function roomTitle() {
	const { lib, get } = env;
	const config = { ...lib.configOL };
	if (!config.number) {
		config.number = parseInt(config.player_number);
	}
	try {
		return get.modetrans(config) || "无名杀";
	} catch (error) {
		return "无名杀";
	}
}

// 等待界面顶部那条房间名（ui.connectStartBar）在开房时已经画好了，改名后同步一下。
function setRoomTitle(title) {
	const { game, ui } = env;
	game.ip = title;
	if (ui.connectStartBar?.firstChild && ui.connectStartBar.firstChild.innerHTML !== title) {
		ui.connectStartBar.firstChild.innerHTML = title;
	}
}

async function openRoom() {
	const { lib, game } = env;
	const api = await loadSdk();
	if (!api) {
		alert("无法连接 GGEMU，请刷新后重试");
		return;
	}
	// 可选密码：用游戏自己的输入框（不阻塞页面），留空或取消就是公开房间。
	const password = await new Promise(resolve => {
		game.prompt("房间密码（可留空，留空或取消即公开房间）", value => resolve(typeof value === "string" ? value.trim() : ""));
	});
	try {
		const seats = Math.min(32, Math.max(2, parseInt(lib.configOL.number || lib.configOL.player_number) || 8));
		const info = await api.room.host({ maxSeats: seats, meta: { label: "等待中" }, password });
		useGgemuNickname(info);
		// 房主的座位在开房前已经用旧昵称显示了，换成 GGEMU 昵称并通知已进来的玩家
		const me = game.connectPlayers?.[0];
		if (me && ggemuNickname) {
			me.initOL(ggemuNickname, env.get.connectAvatar());
			game.updateWaiting();
		}
		const iceServers = await api.room.getIceServers().catch(() => []);
		game.ggemuRoomHost = new RoomHost(info, iceServers);
		game.ggemuRoomHost.locked = Boolean(password);
		setRoomTitle(roomTitle() + (password ? " 🔒" : ""));
	} catch (error) {
		console.error("[ggemu-room] host", error);
		alert(`创建 GGEMU 房间失败：${error?.message || error}`);
	}
}

// ---- 玩家：冒充浏览器 WebSocket ---------------------------------------------------------

class RoomSocket {
	constructor(roomId) {
		this.roomId = roomId;
		this.readyState = 0; // CONNECTING
		this.onopen = null;
		this.onmessage = null;
		this.onerror = null;
		this.onclose = null;
		this.pc = null;
		this.channel = null;
		this.unsubscribe = [];
		this.start().catch(error => this.fail(error));
	}

	async start() {
		const api = await loadSdk();
		if (!api) {
			throw new Error("GGEMU 不可用");
		}
		const info = await api.room.join(this.roomId); // 有密码时 GGEMU 页面会弹出密码框
		useGgemuNickname(info); // 连上房主后发给房主的 init 消息里用这个昵称
		const iceServers = await api.room.getIceServers().catch(() => []);
		const hostPeerId = info.hostPeerId;
		const pc = new RTCPeerConnection({ iceServers });
		const channel = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
		this.pc = pc;
		this.channel = channel;
		forwardIce(pc, hostPeerId);
		channel.onmessage = createReceiver(text => this.onmessage?.({ data: text }));

		this.unsubscribe.push(
			listen("ggemu:room-signal", event => {
				const payload = event.payload;
				if (event.roomId !== this.roomId || event.fromPeerId !== hostPeerId || !payload) {
					return;
				}
				if (payload.kind === "answer") {
					pc.setRemoteDescription({ type: "answer", sdp: payload.sdp }).catch(console.warn);
				} else if (payload.kind === "ice") {
					pc.addIceCandidate(payload.candidate).catch(() => {});
				}
			}),
			listen("ggemu:room-closed", event => {
				if (event.roomId === this.roomId) {
					this.close();
				}
			})
		);

		await pc.setLocalDescription(await pc.createOffer());
		await api.room.signal(hostPeerId, { kind: "offer", sdp: pc.localDescription.sdp });
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("连接房主超时")), CONNECT_TIMEOUT_MS);
			channel.onopen = () => {
				clearTimeout(timeout);
				resolve();
			};
		});

		this.readyState = 1; // OPEN
		channel.onclose = () => this.close();
		pc.onconnectionstatechange = () => {
			if (pc.connectionState === "failed") {
				this.close();
			}
		};
		this.onopen?.({});
	}

	send(text) {
		sendText(this.channel, String(text));
	}

	fail(error) {
		console.warn("[ggemu-room] join", error);
		if (this.readyState === 3) {
			return;
		}
		// 原因交给联机界面的「连接失败」提示（mode/connect.js 里的 takeError）
		lastError =
			error?.code === "GGEMU_ROOM_PASSWORD_CANCELLED"
				? "已取消加入"
				: error?.code === "GGEMU_ROOM_FULL"
				? "房间已满或已经开局"
				: error?.code === "GGEMU_ROOM_NOT_FOUND"
				? "房间已关闭"
				: `加入房间失败：${error?.message || error}`;
		this.cleanup();
		this.onerror?.({});
		this.onclose?.({});
	}

	cleanup() {
		this.readyState = 3; // CLOSED
		this.unsubscribe.forEach(stop => stop());
		this.unsubscribe = [];
		try {
			this.pc?.close();
		} catch (error) {}
		sdk()?.room.leave().catch(() => {});
	}

	close() {
		if (this.readyState === 3) {
			return;
		}
		this.cleanup();
		setTimeout(() => this.onclose?.({}), 0);
	}
}

function connectToRoom(address, callback) {
	const { lib, game, _status } = env;
	if (game.online) {
		return;
	}
	const roomId = address.slice(ROOM_ADDRESS_PREFIX.length).trim();
	_status.connectCallback = callback;
	if (game.ws) {
		game.ws._nocallback = true;
		game.ws.close();
		delete game.ws;
	}
	game.ws = new RoomSocket(roomId);
	game.sandbox = security.createSandbox(address);
	game.ws.onopen = lib.element.ws.onopen;
	game.ws.onmessage = lib.element.ws.onmessage;
	game.ws.onerror = lib.element.ws.onerror;
	game.ws.onclose = lib.element.ws.onclose;
	_status.ip = address;
}

// ---- 联机界面（GGEMU 页面里替换原来的「输入联机地址」） ----------------------------------

const flag = code =>
	/^[A-Z]{2}$/.test(code || "") ? String.fromCodePoint(...[...code].map(letter => 0x1f1e6 + letter.charCodeAt(0) - 65)) + " " : "";

/**
 * 联机模式的界面：GGEMU 房间列表 + 创建房间；从大厅链接进来时直接加入。
 * 原版的地址输入、联机大厅、最近连接、剪贴板邀请都依赖 WebSocket 服务器，在这里没有用，不显示。
 * connect(address) 由 mode/connect.js 提供（含断线重连信息的处理）。
 */
function renderConnectScreen({ connect }) {
	const { ui, game } = env;
	if (ui.ipnode?.ggemuReset) {
		ui.ipnode.ggemuReset(); // 被房主拒绝（已开局、满员等）后回到列表
		return;
	}

	// 无名杀的全局样式把所有 div 设成 position:absolute，面板里的布局要改回普通流。
	if (!document.getElementById("ggemu-rooms-style")) {
		const style = document.createElement("style");
		style.id = "ggemu-rooms-style";
		style.textContent =
			".ggemu-rooms div{position:relative;left:auto;top:auto;transform:none}.ggemu-rooms .ggemu-room-info{display:flex;flex-direction:column;gap:2px;min-width:0}";
		document.head.appendChild(style);
	}
	const panel = document.createElement("div");
	panel.className = "ggemu-rooms";
	panel.style.cssText =
		"position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(520px,calc(100% - 40px));max-height:calc(100% - 120px);display:flex;flex-direction:column;gap:12px;padding:18px;border-radius:12px;background:rgba(30,24,18,.9);color:#f2e6c8;font-family:xinwei,serif;box-shadow:0 8px 32px rgba(0,0,0,.45);z-index:5";
	panel.innerHTML =
		'<div style="display:flex;align-items:center;justify-content:space-between;gap:12px"><span style="font-size:28px">联机房间</span><div data-create class="menubutton highlight large pointerdiv" style="position:relative">创建房间</div></div><div data-status style="font-size:16px;opacity:.75"></div><div data-list style="overflow-y:auto;display:flex;flex-direction:column;gap:8px;font-size:20px"></div>';
	ui.window.appendChild(panel);
	ui.ipnode = panel; // game.clearConnect() 进房间或开房时会移除它

	const status = panel.querySelector("[data-status]");
	const list = panel.querySelector("[data-list]");
	let busy = false;
	const setStatus = text => {
		status.textContent = text;
	};
	const join = address => {
		if (busy) {
			return;
		}
		busy = true;
		setStatus("正在连接房主…");
		connect(address, ok => {
			busy = false;
			if (!ok) {
				setStatus("");
			}
		});
	};

	panel.ggemuReset = () => {
		busy = false;
		setStatus("");
	};

	panel.querySelector("[data-create]").addEventListener("click", event => {
		event.stopPropagation();
		if (busy) {
			return;
		}
		ui.click.shortcut(false);
		ui.click.connectMenu(); // 原版的联机模式选择，选好后点「启」开房
	});

	const render = rooms => {
		const visible = rooms.filter(room => !room.isOwn);
		list.textContent = "";
		if (!visible.length) {
			list.innerHTML = '<div style="opacity:.7;padding:16px 0;text-align:center">暂时没有房间，点「创建房间」开一个，好友就能从这里或 GGEMU 大厅加入</div>';
			return;
		}
		for (const room of visible) {
			const row = document.createElement("div");
			row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:8px;background:rgba(255,255,255,.07)";
			const info = document.createElement("div");
			info.className = "ggemu-room-info";
			const title = document.createElement("div");
			title.textContent = `${room.locked ? "🔒 " : ""}${room.meta?.label || "无名杀"}`;
			const meta = document.createElement("div");
			meta.style.cssText = "font-size:15px;opacity:.7";
			meta.textContent = `${flag(room.country)}${room.host?.displayName || "玩家"} · ${room.occupiedCount}/${room.maxSeats}`;
			info.append(title, meta);
			const button = document.createElement("div");
			button.className = "menubutton highlight pointerdiv";
			button.style.cssText = "position:relative;flex:none;padding:4px 16px";
			button.textContent = room.full ? "已满" : "加入";
			if (room.full) {
				button.style.opacity = ".5";
			} else {
				button.addEventListener("click", () => join(ROOM_ADDRESS_PREFIX + room.roomId));
			}
			row.append(info, button);
			list.appendChild(row);
		}
	};

	let timer = 0;
	const refresh = () => {
		if (!panel.isConnected) {
			clearInterval(timer);
			return;
		}
		Promise.resolve()
			.then(() => {
				const api = sdk();
				if (typeof api?.room?.list !== "function") {
					throw new Error(`GGEMU SDK 版本过旧（${api?.getState?.()?.sdkVersion || "未知"}），请刷新页面`);
				}
				return Promise.race([
					api.room.list(),
					new Promise((_, reject) => setTimeout(() => reject(new Error("GGEMU 没有响应")), 8000)),
				]);
			})
			.then(render)
			.catch(error => {
				list.textContent = `读取房间失败：${error?.message || error}`;
			});
	};

	setStatus("正在连接 GGEMU…");
	loadSdk().then(api => {
		if (!api) {
			setStatus("");
			list.innerHTML = '<div style="opacity:.8;padding:16px 0;text-align:center">联机需要在 GGEMU 中打开本游戏</div>';
			panel.querySelector("[data-create]").style.display = "none";
			return;
		}
		setStatus("");
		refresh();
		timer = setInterval(refresh, 5000);

		// 从 GGEMU 大厅链接进来：直接加入那个房间。
		let pending = "";
		try {
			pending = sessionStorage.getItem(PENDING_JOIN_KEY) || "";
			sessionStorage.removeItem(PENDING_JOIN_KEY);
		} catch (error) {}
		const joinTarget = roomId => {
			if (!roomId || joinStarted || game.online) {
				return;
			}
			joinStarted = true;
			join(ROOM_ADDRESS_PREFIX + roomId);
		};
		joinTarget(pending || api.room.getJoinTarget());
		listen("ggemu:room-join", event => joinTarget(event.roomId));
	});
}

/**
 * 启动时的模式选择画面期间收到 GGEMU 大厅链接：直接进联机模式（init/onload.js 调用）。
 * 不在 GGEMU 页面里时什么都不做。返回取消监听的函数。
 */
export function onLobbyJoinTarget(callback) {
	if (!inGgemuFrame()) {
		return () => {};
	}
	let done = false;
	let stop = () => {};
	const fire = roomId => {
		if (!roomId || done) {
			return;
		}
		done = true;
		stop();
		callback(roomId);
	};
	loadSdk().then(api => {
		if (!api || done) {
			return;
		}
		stop = listen("ggemu:room-join", event => fire(event.roomId));
		fire(api.room.getJoinTarget());
	});
	return () => {
		done = true;
		stop();
	};
}

/** 不在联机模式时收到大厅链接：切到联机模式并重新载入，载入后自动加入。 */
function watchJoinTargetOutsideConnect() {
	const { lib, game } = env;
	if (lib.config.mode === "connect") {
		return;
	}
	loadSdk().then(api => {
		if (!api) {
			return;
		}
		const go = roomId => {
			if (!roomId || joinStarted) {
				return;
			}
			joinStarted = true;
			try {
				sessionStorage.setItem(PENDING_JOIN_KEY, roomId);
			} catch (error) {}
			game.saveConfig("mode", "connect");
			localStorage.setItem(lib.configprefix + "directstart", true);
			game.reload();
		};
		go(api.room.getJoinTarget());
		listen("ggemu:room-join", event => go(event.roomId));
	});
}

export function installGgemuRooms(context) {
	if (!inGgemuFrame() || env) {
		return;
	}
	env = context;
	const { game } = context;

	// 设置 → 开始 → 联机里只对 IP 联机/官方联机大厅有用的选项，GGEMU 里用不上，直接从菜单里去掉：
	// 联机大厅（大厅地址）、联机大厅按钮、读取邀请链接（解析剪贴板里的「分享房间」文本）、使用WSS协议，
	// 重置受信任的服务器列表（GGEMU 里加入房间一律走沙盒，不会询问是否信任服务器），
	// 以及联机昵称（GGEMU 里一律用 GGEMU 昵称，见 useGgemuNickname）。
	const connectConfig = context.lib.mode?.connect?.config;
	if (connectConfig) {
		for (const key of ["hall_ip", "hall_button", "read_clipboard", "wss_mode", "reset_grantedServers", "connect_nickname"]) {
			delete connectConfig[key];
		}
	}

	// 「分享房间」复制的是 IP 联机地址和剪贴板邀请，GGEMU 房间用不上（好友从大厅或房间列表加入）。
	const style = document.createElement("style");
	// 原版「开始游戏/退出联机」(connectbutton1) 和「分享房间」(connectbutton2) 并排，按钮1 靠左放；
	// 分享按钮藏起来后，把按钮1 挪到正中（left/right 为 0 + margin auto，不受按钮内边距影响）。
	style.textContent = ".connectbutton2{display:none!important}.connectbutton1{left:0!important;right:0!important;margin-left:auto!important;margin-right:auto!important}";
	document.head.appendChild(style);

	const originalCreateServer = game.createServer.bind(game);
	game.createServer = function () {
		// Node/Electron 里照旧开 ws 服务器；浏览器里改为开 GGEMU 房间。
		if (context.lib.node && window.require) {
			return originalCreateServer();
		}
		// 和原版「在线房间」开房一样：浏览器里没有 lib.node，先给一个空对象放客户端列表
		if (!context.lib.node) {
			context.lib.node = {};
		}
		game.onlineroom = true; // 跳过原版里 require("ws") 的分支
		originalCreateServer();
		game.onlineroom = false;
		game.ip = roomTitle();
		openRoom();
	};

	const { get } = context;
	const originalConnectNickname = get.connectNickname.bind(get);
	get.connectNickname = function () {
		return ggemuNickname || originalConnectNickname();
	};

	const originalConnect = game.connect.bind(game);
	game.connect = function (ip, callback) {
		if (typeof ip === "string" && ip.startsWith(ROOM_ADDRESS_PREFIX)) {
			return connectToRoom(ip, callback);
		}
		return originalConnect(ip, callback);
	};

	window.nonameGGEMURoom = {
		renderConnectScreen,
		takeError() {
			const message = lastError;
			lastError = "";
			return message;
		},
	};
	watchJoinTargetOutsideConnect();
}
