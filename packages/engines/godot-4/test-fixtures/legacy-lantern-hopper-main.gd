extends Node2D

# Press Make Godot 4 Starter — Lantern Hopper
# Code-driven 2D scene with JSON tuning + dormant JavaScriptBridge live tuning hook.

var tuning := {
	"moveSpeed": 320.0,
	"jumpForce": 560.0,
	"gravityScale": 1.0,
	"reducedMotion": false,
}

var player_pos := Vector2(240.0, 420.0)
var player_vel := Vector2.ZERO
var score := 0
var tick := 0
var lanterns: Array[Vector2] = [
	Vector2(460.0, 360.0),
	Vector2(690.0, 290.0),
	Vector2(920.0, 340.0),
	Vector2(1100.0, 260.0),
]
var collected: Array[bool] = [false, false, false, false]
var floor_y := 560.0

func _ready() -> void:
	_load_config_json()

func _load_config_json() -> void:
	if not FileAccess.file_exists("res://src/config.json"):
		return
	var raw := FileAccess.get_file_as_string("res://src/config.json")
	var parsed = JSON.parse_string(raw)
	if typeof(parsed) == TYPE_DICTIONARY and parsed.has("values") and typeof(parsed["values"]) == TYPE_DICTIONARY:
		for k in parsed["values"].keys():
			tuning[k] = parsed["values"][k]

func _poll_web_bridge() -> void:
	if not OS.has_feature("web"):
		return
	var raw_patch = JavaScriptBridge.eval("window.__PRESSMAKE_GODOT_PENDING_PATCH__ ? window.__PRESSMAKE_GODOT_PENDING_PATCH__() : ''")
	if typeof(raw_patch) == TYPE_STRING and raw_patch.length() > 2:
		var parsed = JSON.parse_string(raw_patch)
		if typeof(parsed) == TYPE_DICTIONARY and parsed.size() > 0:
			for k in parsed.keys():
				tuning[k] = parsed[k]
			JavaScriptBridge.eval("window.__PRESSMAKE_GODOT_CLEAR_PATCH__ && window.__PRESSMAKE_GODOT_CLEAR_PATCH__()")

func _physics_process(delta: float) -> void:
	tick += 1
	if tick % 10 == 0:
		_poll_web_bridge()

	var dir := 0.0
	if Input.is_action_pressed("ui_left") or Input.is_key_pressed(KEY_A):
		dir -= 1.0
	if Input.is_action_pressed("ui_right") or Input.is_key_pressed(KEY_D):
		dir += 1.0

	player_vel.x = dir * float(tuning.get("moveSpeed", 320.0))
	player_vel.y += 1280.0 * float(tuning.get("gravityScale", 1.0)) * delta

	var on_floor := player_pos.y >= floor_y - 0.5
	if on_floor and (Input.is_action_just_pressed("ui_accept") or Input.is_key_pressed(KEY_SPACE) or Input.is_key_pressed(KEY_W)):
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
