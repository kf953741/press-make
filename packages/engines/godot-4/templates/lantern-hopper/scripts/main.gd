extends Node2D

# Press Make Godot 4 Starter — Lantern Hopper
# Code-driven 2D scene with JSON tuning + zero-eval JavaScriptBridge live tuning & Playtest hook.

var tuning := {
	"moveSpeed": 320.0,
	"jumpForce": 560.0,
	"gravityScale": 1.0,
	"reducedMotion": false,
}

var phase := "menu"
var scene_id := "lantern-main"
var run_seed := 42
var player_pos := Vector2(240.0, 420.0)
var player_vel := Vector2.ZERO
var score := 0
var hull := 3
var max_hull := 3
var boost_charge := 1.0
var boost_timer := 0.0
var tick := 0
var recent_events: Array[String] = []
var lanterns: Array[Vector2] = [
	Vector2(460.0, 360.0),
	Vector2(690.0, 290.0),
	Vector2(920.0, 340.0),
	Vector2(1100.0, 260.0),
]
var collected: Array[bool] = [false, false, false, false]
var floor_y := 560.0
var _web_bridge = null
var selected_object_id := ""

func _ready() -> void:
	_load_config_json()
	_init_web_bridge()
	_publish_web_snapshot()

func _init_web_bridge() -> void:
	if not OS.has_feature("web"):
		return
	_web_bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")
	if _web_bridge == null:
		return
	var seed_str: String = str(_web_bridge.getInitialSeedStr())
	if seed_str.is_valid_int():
		run_seed = int(seed_str)

func _load_config_json() -> void:
	if not FileAccess.file_exists("res://src/config.json"):
		return
	var raw := FileAccess.get_file_as_string("res://src/config.json")
	var parsed = JSON.parse_string(raw)
	if typeof(parsed) == TYPE_DICTIONARY and parsed.has("values") and typeof(parsed["values"]) == TYPE_DICTIONARY:
		for k in parsed["values"].keys():
			tuning[k] = parsed["values"][k]

func _reset_run(next_seed: int, auto_play: bool) -> void:
	run_seed = next_seed
	phase = "playing" if auto_play else "menu"
	tick = 0
	score = 0
	hull = max_hull
	boost_charge = 1.0
	boost_timer = 0.0
	selected_object_id = ""
	player_pos = Vector2(240.0, 420.0)
	player_vel = Vector2.ZERO
	collected = [false, false, false, false]
	recent_events = ["game_restart"] if auto_play else []

func _poll_web_bridge() -> bool:
	if _web_bridge == null:
		return false
	selected_object_id = str(_web_bridge.getSelectedObjectId())
	var raw_patch = _web_bridge.consumePendingPatch()
	if typeof(raw_patch) == TYPE_STRING and raw_patch.length() > 2:
		var parsed = JSON.parse_string(raw_patch)
		if typeof(parsed) == TYPE_DICTIONARY and parsed.size() > 0:
			for k in parsed.keys():
				tuning[k] = parsed[k]
	var cmd = _web_bridge.consumePendingCommand()
	if typeof(cmd) == TYPE_STRING and str(cmd).length() > 0:
		var cmd_str: String = str(cmd)
		if cmd_str == "start":
			if phase == "menu":
				phase = "playing"
				recent_events.append("game_start")
		elif cmd_str.begins_with("restart:") or cmd_str.begins_with("reset:"):
			var auto_play := cmd_str.begins_with("restart:")
			var seed_part: String = cmd_str.get_slice(":", 1)
			var next_seed: int = int(seed_part) if seed_part.is_valid_int() else run_seed
			_reset_run(next_seed, auto_play)
			return true
	return false

func _publish_web_snapshot() -> void:
	if _web_bridge == null:
		return
	var passed_count := 0
	for c in collected:
		if c:
			passed_count += 1
	var world_player := to_global(player_pos)
	var hero_bounds := {
		"x": clampf((player_pos.x - 24.0) / 1280.0, 0.0, 0.95),
		"y": clampf((player_pos.y - 24.0) / 720.0, 0.0, 0.95),
		"w": 0.04, "h": 0.07,
	}
	var hero := {
		"sceneId": scene_id, "objectId": "hero-lantern", "kind": "player", "label": "主角灯笼",
		"screenBounds": hero_bounds,
	}
	var inspector_hero := hero.duplicate()
	inspector_hero.merge({
		"parentId": "scene-root", "worldPos": {"x": world_player.x, "y": world_player.y},
		"visible": is_visible_in_tree(), "props": {"hull": hull, "grounded": player_pos.y >= floor_y},
	})
	var objects: Array = [
		{
			"sceneId": scene_id, "objectId": "scene-root", "kind": "scene", "label": "Lantern Hopper",
			"worldPos": {"x": global_position.x, "y": global_position.y}, "visible": is_visible_in_tree(),
			"props": {"floorY": floor_y},
		},
		inspector_hero,
	]
	for i in range(lanterns.size()):
		var world_lantern := to_global(lanterns[i])
		objects.append({
			"sceneId": scene_id, "objectId": "lantern-%d" % i, "kind": "collectible",
			"label": "灯笼 %d" % (i + 1), "parentId": "scene-root",
			"worldPos": {"x": world_lantern.x, "y": world_lantern.y},
			"visible": is_visible_in_tree() and not collected[i], "props": {"collected": collected[i]},
		})
	var snap := {
		"schemaVersion": 1,
		"phase": phase,
		"sceneId": scene_id,
		"tick": tick,
		"seed": run_seed,
		"metrics": {
			"score": score,
			"hull": hull,
			"maxHull": max_hull,
			"ringsPassed": passed_count,
			"totalRings": lanterns.size(),
			"playerX": snappedf(player_pos.x, 0.1),
			"playerY": snappedf(player_pos.y, 0.1),
			"boostCharge": snappedf(boost_charge, 0.01),
			"upgradeCount": 0,
		},
		"recentEvents": recent_events,
		"objects": [hero],
		"inspectorObjects": objects,
	}
	_web_bridge.publishSnapshot(JSON.stringify(snap))

func _physics_process(delta: float) -> void:
	if _poll_web_bridge():
		_publish_web_snapshot()
		queue_redraw()
		return

	if phase == "menu":
		if Input.is_action_just_pressed("ui_accept") or Input.is_key_pressed(KEY_SPACE):
			phase = "playing"
			recent_events.append("game_start")
		_publish_web_snapshot()
		queue_redraw()
		return

	if Input.is_key_pressed(KEY_R):
		_reset_run(run_seed, true)

	tick += 1
	var touch_mask: int = 0
	if _web_bridge != null:
		touch_mask = int(_web_bridge.getTouchMask())

	var dir := 0.0
	if Input.is_action_pressed("ui_left") or Input.is_key_pressed(KEY_A) or (touch_mask & 1) != 0:
		dir -= 1.0
	if Input.is_action_pressed("ui_right") or Input.is_key_pressed(KEY_D) or (touch_mask & 2) != 0:
		dir += 1.0

	var boost_pressed := Input.is_action_pressed("ui_accept") or Input.is_key_pressed(KEY_SPACE) or Input.is_key_pressed(KEY_W) or (touch_mask & 4) != 0
	if boost_pressed and boost_timer <= 0.0 and boost_charge >= 0.35:
		boost_timer = 0.45
		boost_charge = maxf(0.0, boost_charge - 0.55)
		recent_events.append("boost")
	if boost_timer > 0.0:
		boost_timer = maxf(0.0, boost_timer - delta)
	else:
		boost_charge = minf(1.0, boost_charge + delta * 0.25)

	var speed_mult := 1.45 if boost_timer > 0.0 else 1.0
	player_vel.x = dir * float(tuning.get("moveSpeed", 320.0)) * speed_mult
	player_vel.y += 1280.0 * float(tuning.get("gravityScale", 1.0)) * delta

	var on_floor := player_pos.y >= floor_y - 0.5
	if on_floor and boost_pressed:
		player_vel.y = -float(tuning.get("jumpForce", 560.0))

	player_pos += player_vel * delta
	if player_pos.y > floor_y:
		player_pos.y = floor_y
		player_vel.y = 0.0
	player_pos.x = clampf(player_pos.x, 48.0, 1232.0)

	for i in range(lanterns.size()):
		if not collected[i] and player_pos.distance_to(lanterns[i]) < 42.0:
			collected[i] = true
			score += 100
			recent_events.append("objective_hit")

	if recent_events.size() > 24:
		recent_events = recent_events.slice(recent_events.size() - 24)

	_publish_web_snapshot()
	queue_redraw()

func _draw() -> void:
	# Night sky backdrop
	draw_rect(Rect2(0, 0, 1280, 720), Color(0.09, 0.14, 0.24))
	# Ground deck
	draw_rect(Rect2(0, floor_y + 24, 1280, 160), Color(0.16, 0.24, 0.34))
	draw_line(Vector2(0, floor_y + 24), Vector2(1280, floor_y + 24), Color(1.0, 0.83, 0.28), 3.0)
	# Floating lanterns
	for i in range(lanterns.size()):
		if not collected[i]:
			var pos := lanterns[i] + Vector2(0, sin(float(tick) * 0.06 + float(i)) * 6.0)
			draw_circle(pos, 18.0, Color(1.0, 0.84, 0.32))
			draw_circle(pos, 9.0, Color(1.0, 0.96, 0.82))
	# Hero lantern sprite silhouette
	draw_circle(player_pos, 22.0, Color(0.95, 0.42, 0.34))
	draw_circle(player_pos + Vector2(0, -4), 10.0, Color(1.0, 0.92, 0.65))
	if selected_object_id == "hero-lantern":
		draw_arc(player_pos, 28.0, 0.0, TAU, 32, Color(1.0, 0.83, 0.28), 3.0, true)
