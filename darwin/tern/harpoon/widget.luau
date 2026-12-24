local directions = { H = "left", J = "down", K = "up", L = "right" }
local states = {
	working = "Working",
	waiting_input = "Needs input",
	idle = "Idle",
	failed = "Failed",
}

local tokens, hovered = {}, {}

local function update(ui, model)
	for _, card in model.cards do
		local k = card.key
		local position = `{directions[k]} ({k})`
		if card.filled then
			tokens[k] = card.token
			ui.classes(k, `hp-slot hp-{k} hp-{card.state}`
				.. (if card.current then " hp-current" else "")
				.. (if card.fresh then " hp-fresh" else ""))
			ui.attr(k, "aria-label", `Harpoon {position}: {card.title}, {card.project}, {states[card.state]}`
				.. (if card.current then ", current" else "")
				.. (if card.fresh then ", new activity" else ""))
			ui.unset(k, "title")
		else
			tokens[k] = nil
			ui.classes(k, `hp-slot hp-{k} hp-empty`)
			ui.attr(k, "aria-label", `Harpoon {position}: empty. Open switcher`)
			ui.attr(k, "title", "Empty position · Open Harpoon")
		end
	end
end

local function mount(ui, model)
	ui.el("strip", "", "div")
	ui.classes("strip", "hp-strip")
	ui.attr("strip", "role", "group")
	ui.attr("strip", "aria-label", "Harpoon conversations")
	for _, card in model.cards do
		local k = card.key
		ui.el(k, "strip", "button")
		ui.el(k .. "arrow", k, "div")
		ui.classes(k .. "arrow", "hp-arrow")
		ui.icon(k .. "arrow", "arrow-" .. directions[k])
		ui.el(k .. "dot", k, "div")
		ui.classes(k .. "dot", "hp-dot")
		ui.bind(k, "click")
		ui.bind(k, "pointerenter")
		ui.bind(k, "pointerleave")
	end
	update(ui, model)
end

local function event(ui, ev)
	local k = ev.key
	local token = tokens[k]
	if ev.ev == "click" then
		if token then ui.send("strip", "jump", token) else ui.send("strip", "show", "") end
	elseif ev.ev == "pointerenter" and token then
		hovered[k] = token
		ui.send("strip", "hover", token)
	elseif ev.ev == "pointerleave" and hovered[k] then
		-- A slot can close or change hands while the pointer is resting on it.
		ui.send("strip", "leave", hovered[k])
		hovered[k] = nil
	end
end

return { mount = mount, update = update, event = event }
