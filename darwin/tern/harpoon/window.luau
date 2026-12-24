--!strict

-- H/J/K/L are also left/down/up/right. Neither focus nor status changes a seat.
local keys = { "H", "J", "K", "L" }
local mount = "harpoon"

type Chat = {
	pane: number,
	file: string?,
	pid: number?,
	token: string,
	state: string,
	stamp: number?,
	updated: number?,
	fresh: boolean,
}

type Snapshot = {
	current: Chat?,
	back: Chat?,
	live: { [number]: AgentBlock },
	names: { [number]: string },
}

local slots: { [string]: Chat } = {}
local known: { [number]: Chat } = {}
local latest: Chat? = nil
local earlier: Chat? = nil
local previousFocus: number? = nil
local serial = 0
local storage: string? = nil
local dirty = false

local function position(chat: Chat): string?
	for key, occupant in slots do
		if occupant == chat then return key end
	end
	return nil
end

-- Fast turns can start and finish between Tern's agent-state samples. Detect a
-- changed reply at the next snapshot, with bounded work even for a long answer.
local function stamp(text: string?): number?
	if not text or text == "" then return nil end
	local n = #text
	for i = 1, math.min(n, 512) do
		n = bit32.band(n * 33 + string.byte(text, i), 0xffffffff)
	end
	return n
end

local function track(agent: AgentBlock): Chat
	local found = known[agent.pane]
	if found then return found end
	serial += 1
	local chat: Chat = {
		pane = agent.pane, file = agent.omp_session_file, pid = agent.pid,
		token = tostring(serial), state = agent.state, stamp = stamp(agent.last_message), fresh = false,
	}
	known[agent.pane] = chat
	return chat
end

local function seat(chat: Chat)
	if position(chat) then return end
	for _, key in keys do
		if not slots[key] then
			slots[key] = chat
			dirty = true
			return
		end
	end
end

local function visit(agent: AgentBlock)
	local chat = track(agent)
	seat(chat)
	if latest ~= chat then earlier, latest = latest, chat end
end

local function forget(chat: Chat)
	local key = position(chat)
	if key then
		slots[key] = nil
		dirty = true
	end
	known[chat.pane] = nil
	if earlier == chat then earlier = nil end
	if latest == chat then latest, earlier = earlier, nil end
end

-- Keep muscle memory through reloads without persisting chat text, paths or commands.
local function save()
	if not dirty or not storage then return end
	local saved = {}
	for key, chat in slots do
		saved[key] = { pane = chat.pane, pid = chat.pid, session = if chat.file then tern.sha256(chat.file) else nil }
	end
	tern.kv.set(storage, saved)
	dirty = false
end

local function restore(cx: WindowCx, live: { [number]: AgentBlock })
	storage = "positions:" .. cx:window_key()
	local saved = tern.kv.get(storage)
	if not saved then return end
	for _, key in keys do
		local item = saved[key]
		if not item then continue end
		local agent = live[item.pane]
		if agent and (not item.pid or not agent.pid or item.pid == agent.pid)
			and (not item.session or not agent.omp_session_file or item.session == tern.sha256(agent.omp_session_file)) then
			slots[key] = track(agent)
		else
			dirty = true
		end
	end
end

local function observe(slot: Chat, agent: AgentBlock, current: boolean, finished: AgentFinishedEvent?)
	-- Some metadata arrives after the pane does. Don't forget an identity when
	-- a daemon temporarily has nothing to report.
	if (agent.omp_session_file and not slot.file) or (agent.pid and not slot.pid) then
		slot.file = agent.omp_session_file or slot.file
		slot.pid = agent.pid or slot.pid
		if position(slot) then dirty = true end
	end
	local state: string = agent.state
	local result = if finished and finished.pane == slot.pane then finished.result else nil
	local ended = state == "idle" and (result == "done" or result == "failed")
	if state == "idle" and (if ended then result == "failed" else slot.state == "failed") then
		state = "failed"
	end
	local reply = stamp(agent.last_message) or slot.stamp
	if ended or slot.state ~= state or slot.stamp ~= reply then
		slot.updated = os.time()
		slot.fresh = not current
		slot.state, slot.stamp = state, reply
	elseif current then
		slot.fresh = false
	end
end

local function snapshot(cx: WindowCx, finished: AgentFinishedEvent?): Snapshot
	local focused = cx.session:focused()
	local agents = cx.agents:list()
	local live: { [number]: AgentBlock } = {}
	for _, agent in agents do
		if agent.state ~= "exited" then live[agent.pane] = agent end
	end
	for pane, chat in known do
		local agent = live[pane]
		if not agent or (chat.file and agent.omp_session_file and chat.file ~= agent.omp_session_file)
			or (chat.pid and agent.pid and chat.pid ~= agent.pid) then
			forget(chat)
		else
			observe(chat, agent, focused == pane, finished)
		end
	end

	local first = not storage and next(live) ~= nil
	if first then restore(cx, live) end
	-- Shells can enter omp and lose focus between two agent_state samples.
	if previousFocus and previousFocus ~= focused and live[previousFocus] then visit(live[previousFocus]) end
	if focused and live[focused] then visit(live[focused]) end
	previousFocus = focused
	if first then
		for _, agent in agents do
			if slots.H and slots.J and slots.K and slots.L then break end
			if live[agent.pane] then seat(track(agent)) end
		end
	end
	save()
	-- A rename belongs to the tab, not its focused pane. Resolve it afresh
	-- across sessions so a rename, move or split never changes a slot's identity.
	local names: { [number]: string } = {}
	for _, tab in cx.session:tabs() do
		if tab.name and tab.name ~= "" then names[tab.id] = tab.name end
	end
	local current = if focused then known[focused] else nil
	return { current = current, back = if current == latest then earlier else latest, live = live, names = names }
end

local function plain(raw: string?): string
	if not raw then return "" end
	return (raw:gsub("\27%][^\7\27]*\7?", ""):gsub("\27%[[0-?]*[ -/]*[@-~]", "")
		:gsub("\226\128[\168-\174]", " "):gsub("\226\129[\166-\169]", "")
		:gsub("[%s%c]+", " "):gsub("^ ", ""):gsub(" $", ""))
end

local trailing = { a = true, an = true, the = true, to = true, of = true, ["for"] = true,
	["in"] = true, on = true, with = true, ["and"] = true, from = true }

local function shortTitle(title: string): string
	-- Generated titles often spend their first two words on a font icon
	-- and a category. Keep the subject instead, including ticket numbers.
	local icon = utf8.codepoint(title)
	if (icon >= 0xe000 and icon <= 0xf8ff) or icon >= 0xf0000 then
		title = title:gsub("^%S+%s+", ""):gsub("^[A-Z]+:%s+", "")
	end
	local cut = utf8.offset(title, 35)
	if not cut or cut > #title then return title end
	-- A long first identifier is more useful intact than cut mid-token.
	local boundary = title:sub(1, cut):match("^(.+) ")
	if not boundary then return title:match("^%S+") or title end
	local words = boundary:gsub("[%s,;:/%-]+$", "")
	while true do
		local subject, tail = words:match("^(.+) (%S+)$")
		if not subject or not trailing[tail:lower()] then break end
		words = subject
	end
	return if words ~= "" then words else title
end

local function agentPane(cx: WindowCx, pane: number): PaneInfo?
	local info = cx.session:pane(pane)
	return if info and info.kind == "agent" and not info.exited then info else nil
end

local showing = false
local placing: Chat? = nil
local preview: Chat? = nil
local hovering: string? = nil
local hoverTimer: TimerHandle? = nil
local timer: TimerHandle? = nil
local widget = false

local function titleFor(agent: AgentBlock, info: PaneInfo, name: string?): (string, string)
	if name then return name, name end
	local title = plain(info.title)
	if title == agent.command or (info.running and title == info.running.line) then title = "" end
	if title == "" or title:lower() == "omp" or title:lower() == "agent" then
		title = plain(if agent.model then agent.model:match("[^/]+$") else nil)
		if title == "" then title = "Untitled chat" end
	end
	return shortTitle(title), title
end

local function card(cx: WindowCx, view: Snapshot, key: string?, chat: Chat?): any
	local info = if chat then agentPane(cx, chat.pane) else nil
	if not chat or not info then return { key = key, filled = false } end
	local agent = view.live[chat.pane]
	local project = plain(agent.cwd:match("([^/\\]+)[/\\]*$"))
	local title, full = titleFor(agent, info, if info.tab then view.names[info.tab] else nil)
	local result: any = {
		key = key, filled = true, token = chat.token, title = title, fullTitle = full,
		project = if project ~= "" then project else "Workspace",
		state = chat.state, current = view.current == chat, fresh = chat.fresh,
	}
	if showing or chat == preview then
		result.age = if chat.updated then tern.i18n.ago(chat.updated) else ""
	end
	return result
end

local function model(cx: WindowCx, view: Snapshot)
	local cards, back, source = {}, nil, ""
	for i, key in keys do
		local chat = slots[key]
		local item = card(cx, view, key, chat)
		cards[i] = item
		if item.filled then
			if chat == view.back then back = item end
			if item.current then source = item.title end
		end
	end
	if showing then
		if view.current and source == "" then
			source = card(cx, view, nil, view.current).title or ""
		end
		if view.back and not back then
			local item = card(cx, view, nil, view.back)
			if item.filled then back = item end
		end
	end
	return { cards = cards, previous = back, source = source,
		assigning = placing ~= nil, canAssign = view.current ~= nil }
end

local function stopTimer()
	if timer then timer:cancel() timer = nil end
end

local function hidePreview()
	hovering = nil
	if hoverTimer then hoverTimer:cancel() hoverTimer = nil end
	if preview then
		preview = nil
		stopTimer()
		tern.ui.unmount("preview")
	end
end

local function dismissed()
	showing, placing = false, nil
	stopTimer()
end

local function close()
	if showing then
		dismissed()
		tern.ui.unmount(mount)
	end
end

local function publish(cx: WindowCx, view: Snapshot)
	if placing and view.current ~= placing then close() end
	local data = model(cx, view)
	if widget then tern.ui.update("strip", data) end
	if showing then tern.ui.update(mount, data) end
	if preview then
		for _, item in data.cards do
			if item.token == preview.token then
				tern.ui.update("preview", item)
				return
			end
		end
		hidePreview()
	end
end

local function refresh(cx: WindowCx, finished: AgentFinishedEvent?)
	publish(cx, snapshot(cx, finished))
end

-- Update ages and names while the deck or a hover card is visible.
local function tick(cx: WindowCx?)
	if not cx or not (showing or preview) then return end
	timer = tern.timer(1000, tick)
	refresh(cx)
end

local function findToken(token: string): Chat?
	for _, chat in slots do
		if chat.token == token then return chat end
	end
	return nil
end

local function hover(token: string)
	if showing then return end
	hidePreview()
	hovering = token
	hoverTimer = tern.timer(180, function(cx)
		hoverTimer = nil
		if not cx or hovering ~= token then return end
		local view = snapshot(cx)
		local chat = findToken(token)
		if not chat then publish(cx, view) return end
		preview = chat
		local item = card(cx, view, position(chat), chat)
		if not item.filled then hidePreview() return end
		tern.ui.mount("preview", { ui = "preview", slot = "overlay.panel", model = item,
			closed = function() preview = nil stopTimer() end })
		timer = tern.timer(1000, tick)
	end)
end

local function jump(cx: WindowCx, view: Snapshot, chat: Chat?)
	hidePreview()
	close()
	if chat and known[chat.pane] == chat and agentPane(cx, chat.pane) then
		cx.layout:focus(chat.pane)
	else
		publish(cx, view)
	end
end

local function place(cx: WindowCx, view: Snapshot, key: string)
	local source = placing
	if not source or source ~= view.current or not table.find(keys, key) then close() return end
	local from = position(source)
	if from then slots[from] = slots[key] end
	slots[key] = source
	dirty = true
	save()
	close()
	publish(cx, view)
end

local function deckEvent(ev, cx: WindowCx)
	if not showing or ev.key ~= "deck" then return end
	if ev.ev == "close" then close() return end
	local view = snapshot(cx)
	if ev.ev == "toggle" then
		placing = if placing then nil else view.current
		publish(cx, view)
	elseif ev.ev == "assign" then
		place(cx, view, ev.value)
	elseif ev.ev == "jump" then
		jump(cx, view, findToken(ev.value))
	elseif ev.ev == "back" and view.back and view.back.token == ev.value then
		jump(cx, view, view.back)
	end
end

local function open(cx: WindowCx, assign: boolean)
	hidePreview()
	local view = snapshot(cx)
	if assign and not view.current then
		cx:toast("info", "Focus a conversation to place it")
		return
	end
	placing = if assign then view.current else nil
	if showing then publish(cx, view) return end
	showing = true
	-- The deck's stage-trapped layer owns arrows, but unlike overlay.modal it
	-- still lets Tern dispatch the second Shift tap to this window.
	tern.ui.mount(mount, { slot = "overlay.panel", model = model(cx, view), event = deckEvent,
		closed = function(reason, _error, later)
			dismissed()
			if reason == "failed" then later:toast("error", "Harpoon could not display the switcher") end
		end,
	})
	timer = tern.timer(1000, tick)
end

local function stripEvent(ev, cx: WindowCx)
	if ev.ev == "hover" then
		hover(ev.value)
	elseif ev.ev == "leave" and hovering == ev.value then
		hidePreview()
	elseif ev.ev == "jump" then
		local view = snapshot(cx)
		jump(cx, view, findToken(ev.value))
	elseif ev.ev == "show" then
		open(cx, false)
	end
end

tern.command({ id = "tap", title = "Switch or return to previous conversation", run = function(cx)
	if not showing then open(cx, false)
	elseif placing then close()
	else
		local view = snapshot(cx)
		jump(cx, view, view.back)
	end
end })
tern.command({ id = "show", title = "Switch conversations", icon = "layers", run = function(cx)
	if showing then close() else open(cx, false) end
end })
tern.command({ id = "place", title = "Place current conversation", icon = "pin", run = function(cx)
	if placing then close() else open(cx, true) end
end })
for _, key in keys do
	tern.command({ id = key:lower(), title = "Jump to " .. key, icon = "message", run = function(cx)
		local original = slots[key]
		local view = snapshot(cx)
		if original and original ~= slots[key] then publish(cx, view) return end
		if not slots[key] then cx:toast("info", "Harpoon " .. key .. " is empty") end
		jump(cx, view, slots[key])
	end })
end

-- window_start does not repeat on reload. Mount once the window has settled.
tern.timer(0, function(cx)
	if not cx then return end
	tern.ui.mount("strip", { ui = "widget", slot = "statusbar.widget",
		model = model(cx, snapshot(cx)), event = stripEvent, closed = function() widget = false hidePreview() end })
	widget = true
end)
tern.on("window_start", function(cx) refresh(cx) end)
tern.on("focus", function(_ev, cx) close() refresh(cx) end)
tern.on("session_ended", function(_ev, cx) refresh(cx) end)
tern.on("pane_closed", function(ev, cx)
	local chat = known[ev.pane]
	if chat then forget(chat) refresh(cx) end
end)
tern.on("command_finished", function(ev, cx)
	if known[ev.pane] then refresh(cx) end
end)
tern.on("agent_state", function(ev, cx)
	if known[ev.pane] or ev.pane == cx.session:focused() then refresh(cx) end
end)
tern.on("agent_finished", function(ev: AgentFinishedEvent, cx: WindowCx)
	if known[ev.pane] or ev.pane == cx.session:focused() then refresh(cx, ev) end
end)
