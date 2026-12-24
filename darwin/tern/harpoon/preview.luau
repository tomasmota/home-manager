local positions = { H = "← H", J = "↓ J", K = "↑ K", L = "→ L" }
local states = {
	working = "Working",
	waiting_input = "Needs input",
	idle = "Idle",
	failed = "Failed",
}

local function update(ui, card)
	ui.classes("preview", `hp-preview hp-{card.key} hp-{card.state}`
		.. (if card.current then " hp-current" else "")
		.. (if card.fresh then " hp-fresh" else ""))
	ui.text("position", positions[card.key])
	ui.text("project", card.project)
	ui.text("title", card.title)
	ui.text("state", states[card.state])
	ui.text("age", card.age)
end

local function mount(ui, card)
	local function part(key, parent, class, text)
		ui.el(key, parent, "div")
		ui.classes(key, class)
		if text then ui.text(key, text) end
	end

	ui.el("preview", "", "div")
	ui.attr("preview", "role", "tooltip")
	part("path", "preview", "hp-path")
	part("position", "path", "hp-position")
	part("folder", "path", "hp-folder")
	ui.icon("folder", "folder")
	part("project", "path", "hp-project")
	part("here", "path", "hp-here", "Current")
	part("new", "path", "hp-new", "New")
	part("title", "preview", "hp-title")
	part("meta", "preview", "hp-meta")
	part("dot", "meta", "hp-dot")
	part("state", "meta", "hp-state")
	part("age", "meta", "hp-age")
	update(ui, card)
end

return { mount = mount, update = update }
