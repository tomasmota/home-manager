local states = {
	working = "Working",
	waiting_input = "Needs input",
	idle = "Idle",
	failed = "Failed",
}

local directions = { H = "left", J = "down", K = "up", L = "right" }
local actions = {
	ArrowLeft = "H", ArrowDown = "J", ArrowUp = "K", ArrowRight = "L",
	h = "H", j = "J", k = "K", l = "L", a = "toggle",
}

-- Keep the buttons and their focus across updates.
local tokens = {}
local previous, assigning, canAssign

local function enabled(ui, key, on)
	if on then ui.unset(key, "disabled") else ui.attr(key, "disabled", "true") end
end

local function update(ui, model)
	local any, current = false, false
	for _, card in model.cards do
		if card.filled then any = true end
		if card.current then current = true end
	end
	assigning, canAssign = model.assigning, model.canAssign
	previous = if not assigning and model.previous then model.previous.token else nil
	ui.classes("panel", if assigning then "hp-panel hp-assigning" else "hp-panel")
	ui.field("hint", if assigning then "Choose a direction"
		elseif any then "Arrow keys to switch"
		elseif canAssign then "Assign a direction to this chat"
		else "Open an omp chat to get started")
	ui.classes("toggle", if canAssign then "hp-action" else "hp-hidden")
	ui.text("toggleLabel", if assigning then "Switcher" elseif current then "Move current" else "Assign current")
	ui.text("closeLabel", if assigning then "Cancel" else "Close")

	enabled(ui, "back", previous)
	if assigning then
		ui.text("backLabel", if current then "Moving" else "Assigning")
		ui.text("backTitle", model.source)
	elseif previous then
		ui.text("backLabel", "Previous")
		ui.text("backTitle", model.previous.title)
	else
		ui.text("backLabel", if any then "No previous chat" else "No chats assigned")
		ui.text("backTitle", if any then "" elseif canAssign then "Choose Assign current" else "Open an omp chat")
	end

	for _, card in model.cards do
		local k = card.key
		tokens[k] = card.token
		enabled(ui, k, card.filled or assigning)
		ui.classes(k, `hp-card hp-{k}`
			.. (if card.filled then ` hp-{card.state}` else " hp-empty")
			.. (if card.current then " hp-current" else "")
			.. (if card.fresh then " hp-fresh" else ""))
		ui.text(k .. "choice", if not assigning or not card.filled then ""
			elseif card.current then "Keep here" elseif current then "Swap" else "Replace")
		ui.text(k .. "project", card.project or "")
		ui.text(k .. "title", if card.filled then card.title elseif assigning then "Place here" else "Unassigned")
		if card.filled then ui.attr(k, "title", card.fullTitle) else ui.unset(k, "title") end
		ui.text(k .. "state", states[card.state] or "")
		ui.text(k .. "age", card.age or "")
	end
end

local function mount(ui, model)
	local function part(key, parent, class, text)
		ui.el(key, parent, "div")
		ui.classes(key, class)
		if text then ui.text(key, text) end
	end
	local function button(key, parent)
		ui.el(key, parent, "button")
		ui.bind(key, "click")
	end

	part("deck", "", "hp-deck")
	ui.bind("deck", "click")
	part("panel", "deck", "hp-panel")
	part("bar", "panel", "hp-bar")
	part("mark", "bar", "hp-mark")
	ui.icon("mark", "compass")
	part("name", "bar", "hp-name", "Harpoon")
	-- An omp surface reclaims focus from buttons on the next frame. A read-only
	-- field keeps the direction keys here without blocking global modifier taps.
	ui.el("hint", "bar", "input")
	ui.classes("hint", "hp-hint")
	ui.attr("hint", "readonly", "true")
	ui.attr("hint", "aria-label", "Harpoon direction")
	ui.bind("deck", "keydown")
	button("toggle", "bar")
	part("toggleLabel", "toggle", "hp-label")
	part("toggleChord", "toggle", "hp-kbd", "A")
	button("close", "bar")
	ui.classes("close", "hp-action")
	part("closeLabel", "close", "hp-close-label")
	part("esc", "close", "hp-kbd", "Esc")

	part("cards", "panel", "hp-cards")
	button("back", "cards")
	ui.classes("back", "hp-back")
	part("shift", "back", "hp-kbd", "Shift")
	part("backInfo", "back", "hp-back-info")
	part("backLabel", "backInfo", "hp-back-label")
	part("backTitle", "backInfo", "hp-back-title")

	for _, card in model.cards do
		local k = card.key
		local direction = directions[k]
		button(k, "cards")
		part(k .. "top", k, "hp-top")
		part(k .. "key", k .. "top", "hp-key")
		part(k .. "arrow", k .. "key", "hp-arrow")
		ui.icon(k .. "arrow", "arrow-" .. direction)
		ui.attr(k .. "arrow", "aria-label", direction)
		part(k .. "letter", k .. "top", "hp-letter", k)
		part(k .. "here", k .. "top", "hp-here", "Current")
		part(k .. "new", k .. "top", "hp-new", "New")
		part(k .. "choice", k .. "top", "hp-choice")
		part(k .. "path", k, "hp-path")
		part(k .. "folder", k .. "path", "hp-folder")
		ui.icon(k .. "folder", "folder")
		part(k .. "project", k .. "path", "hp-project")
		part(k .. "title", k, "hp-title")
		part(k .. "meta", k, "hp-meta")
		part(k .. "dot", k .. "meta", "hp-dot")
		part(k .. "state", k .. "meta", "hp-state")
		part(k .. "age", k .. "meta", "hp-age")
	end
	ui.shortcut("deck", "enter", "back")
	ui.shortcut("deck", "escape", "close")
	update(ui, model)
	ui.layer("deck", "modal", { trap = "stage", focus = "hint" })
end

local function event(ui, ev)
	local action = if ev.ev == "shortcut" then ev.value else ev.key
	if ev.ev == "keydown" then
		if ev.alt or ev.shift or ev.primary or ev.secondary then return end
		action = actions[ev.value]
		if not action then return end
	end
	if assigning and directions[action] then
		ui.send("deck", "assign", action)
	elseif tokens[action] then
		ui.send("deck", "jump", tokens[action])
	elseif action == "back" and previous then
		ui.send("deck", "back", previous)
	elseif action == "toggle" and canAssign then
		ui.focus("hint")
		ui.send("deck", "toggle", "")
	elseif action == "close" or (action == "deck" and ev.target == "deck") then
		ui.send("deck", "close", "")
	end
end

return { mount = mount, update = update, event = event }
