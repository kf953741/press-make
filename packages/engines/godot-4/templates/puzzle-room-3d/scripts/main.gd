extends Node3D

# Press Make Godot 4 Compatibility 3D Starter — Puzzle Room 3D
# Pure safe GDScript 3D isometric stone-block puzzle with zero-eval JavaScriptBridge
# and touchControls="none" opt-out for direct click/drag & keyboard play.

const SCENE_ID := "puzzle-room-main"
const CELL_SIZE := 1.4
const GRID_MIN := -3
const GRID_MAX := 3
const PEDESTAL_CELL := Vector2i(2, -2)
const PLATE_CELLS = [Vector2i(2, 0), Vector2i(0, -2)]
const BASELINE_PLAYER := Vector2i(-2, 0)
const BASELINE_CRATES = [Vector2i(-1, 0), Vector2i(0, 1)]

@onready var camera: Camera3D = $Camera3D
@onready var sun_light: DirectionalLight3D = $DirectionalLight3D
@onready var crate_a_mesh: MeshInstance3D = $CrateA
@onready var crate_b_mesh: MeshInstance3D = $CrateB
@onready var plate_a_mesh: MeshInstance3D = $PressurePlateA
@onready var plate_b_mesh: MeshInstance3D = $PressurePlateB
@onready var pedestal_mesh: MeshInstance3D = $CrystalPedestal
@onready var crystal_mesh: MeshInstance3D = $CrystalCore
@onready var player_mesh: MeshInstance3D = $PlayerOrb

var tuning := {
	"cameraZoom": 1.0,
	"cratePushSpeed": 9.0,
	"roomGlow": 1.1,
	"reducedMotion": false,
}

var phase := "menu"
var run_seed := 42
var tick := 0
var score := 0
var moves_count := 0
var plates_active := 0
var pedestal_unlocked := false
var player_cell := BASELINE_PLAYER
var crate_cells: Array[Vector2i] = [BASELINE_CRATES[0], BASELINE_CRATES[1]]
var recent_events: Array[String] = []
var selected_object_id := ""

var _web_bridge = null
var _drag_active := false
var _drag_triggered := false
var _drag_start_screen := Vector2.ZERO
var _drag_start_cell := Vector2i.ZERO
var _move_cooldown := 0.0

func _ready() -> void:
	_load_config_json()
	_apply_crate_texture()
	_init_web_bridge()
	_snap_all_meshes()
	_apply_visual_tuning()
	_publish_web_snapshot()

func _apply_crate_texture() -> void:
	var manifest_path := "res://src/assets.manifest.json"
	if not FileAccess.file_exists(manifest_path):
		return
	var manifest = JSON.parse_string(FileAccess.get_file_as_string(manifest_path))
	if not manifest is Dictionary or not manifest.get("slots") is Array:
		return
	for slot in manifest["slots"]:
		if not slot is Dictionary or slot.get("slotId") != "hero-cube":
			continue
		var asset_path := str(slot.get("adoptedPath", "")).trim_prefix("./")
		if not asset_path.begins_with("assets/") or ".." in asset_path.split("/"):
			return
		if asset_path.get_extension().to_lower() not in ["png", "jpg", "jpeg", "webp", "svg"]:
			return
		var texture := ResourceLoader.load("res://" + asset_path, "Texture2D") as Texture2D
		if texture == null:
			return
		for crate in [crate_a_mesh, crate_b_mesh]:
			var material := crate.get_surface_override_material(0) as StandardMaterial3D
			if material != null:
				material.albedo_texture = texture
		return

func _init_web_bridge() -> void:
	if not OS.has_feature("web"):
		return
	_web_bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")
	if _web_bridge == null:
		return
	# Respect touchControls: "none" opt-out so pointer/touch drag works directly on 3D canvas
	_web_bridge.setTouchControlsVisible(false)
	var seed_str: String = str(_web_bridge.getInitialSeedStr())
	if seed_str.is_valid_int():
		run_seed = int(seed_str)

func _load_config_json() -> void:
	if not FileAccess.file_exists("res://src/config.json"):
		return
	var raw := FileAccess.get_file_as_string("res://src/config.json")
	var parsed = JSON.parse_string(raw)
	if typeof(parsed) == TYPE_DICTIONARY:
		if parsed.has("defaultSeed") and (typeof(parsed["defaultSeed"]) == TYPE_INT or typeof(parsed["defaultSeed"]) == TYPE_FLOAT):
			run_seed = int(parsed["defaultSeed"])
		if parsed.has("values") and typeof(parsed["values"]) == TYPE_DICTIONARY:
			for k in parsed["values"].keys():
				tuning[k] = parsed["values"][k]

func _cell_to_world(cell: Vector2i, y_height: float) -> Vector3:
	return Vector3(float(cell.x) * CELL_SIZE, y_height, float(cell.y) * CELL_SIZE)

func _is_cell_valid(cell: Vector2i) -> bool:
	if cell.x < GRID_MIN or cell.x > GRID_MAX or cell.y < GRID_MIN or cell.y > GRID_MAX:
		return false
	if cell == PEDESTAL_CELL:
		return false
	return true

func _find_crate_at(cell: Vector2i) -> int:
	for i in range(crate_cells.size()):
		if crate_cells[i] == cell:
			return i
	return -1

func _push_event(name_str: String) -> void:
	recent_events.append(name_str)
	if recent_events.size() > 24:
		recent_events = recent_events.slice(recent_events.size() - 24)

func _reset_run(next_seed: int, auto_play: bool) -> void:
	run_seed = next_seed
	phase = "playing" if auto_play else "menu"
	tick = 0
	score = 0
	moves_count = 0
	plates_active = 0
	pedestal_unlocked = false
	selected_object_id = ""
	_drag_active = false
	_drag_triggered = false
	_move_cooldown = 0.0
	player_cell = BASELINE_PLAYER
	crate_cells = [BASELINE_CRATES[0], BASELINE_CRATES[1]]
	recent_events = ["game_restart"] if auto_play else []
	_snap_all_meshes()
	_apply_visual_tuning()

func _snap_all_meshes() -> void:
	if player_mesh != null:
		player_mesh.position = _cell_to_world(player_cell, 0.52)
	if crate_a_mesh != null:
		crate_a_mesh.position = _cell_to_world(crate_cells[0], 0.56)
	if crate_b_mesh != null:
		crate_b_mesh.position = _cell_to_world(crate_cells[1], 0.56)
	if plate_a_mesh != null:
		plate_a_mesh.position = _cell_to_world(PLATE_CELLS[0], 0.06)
	if plate_b_mesh != null:
		plate_b_mesh.position = _cell_to_world(PLATE_CELLS[1], 0.06)
	if pedestal_mesh != null:
		pedestal_mesh.position = _cell_to_world(PEDESTAL_CELL, 0.32)
	if crystal_mesh != null:
		crystal_mesh.position = _cell_to_world(PEDESTAL_CELL, 1.35)

func _try_step(dir: Vector2i) -> bool:
	if phase != "playing" or dir == Vector2i.ZERO:
		return false
	var target := player_cell + dir
	if not _is_cell_valid(target):
		return false
	var crate_idx := _find_crate_at(target)
	if crate_idx >= 0:
		var next_crate := target + dir
		if not _is_cell_valid(next_crate) or _find_crate_at(next_crate) >= 0:
			return false
		crate_cells[crate_idx] = next_crate
		player_cell = target
		moves_count += 1
		score += 25
		_push_event("crate_pushed")
	else:
		player_cell = target
		moves_count += 1
		score += 5
		_push_event("step_moved")
	_evaluate_plates()
	return true

func _try_direct_crate_drag(start_cell: Vector2i, dir: Vector2i) -> bool:
	if phase != "playing" or dir == Vector2i.ZERO:
		return false
	var idx := _find_crate_at(start_cell)
	if idx < 0:
		# Pick nearest crate within 1 tile so pointer drags feel forgiving and responsive
		for i in range(crate_cells.size()):
			var d := crate_cells[i] - start_cell
			if absi(d.x) + absi(d.y) <= 1:
				idx = i
				break
	if idx >= 0:
		var cur := crate_cells[idx]
		var dest := cur + dir
		if _is_cell_valid(dest) and _find_crate_at(dest) < 0:
			crate_cells[idx] = dest
			player_cell = cur
			moves_count += 1
			score += 25
			_push_event("crate_pushed")
			_evaluate_plates()
			return true
	return _try_step(dir)

func _evaluate_plates() -> void:
	var prev_active := plates_active
	var count := 0
	for p_cell in PLATE_CELLS:
		if _find_crate_at(p_cell) >= 0:
			count += 1
	plates_active = count
	if plates_active > prev_active:
		score += 100
		_push_event("plate_activated")
	if plates_active >= PLATE_CELLS.size() and not pedestal_unlocked:
		pedestal_unlocked = true
		phase = "cleared"
		score += 300
		_push_event("puzzle_solved")

func _screen_to_grid(screen_pos: Vector2) -> Vector2i:
	if camera == null:
		return player_cell
	var origin := camera.project_ray_origin(screen_pos)
	var normal := camera.project_ray_normal(screen_pos)
	var floor_plane := Plane(Vector3.UP, 0.0)
	var hit = floor_plane.intersects_ray(origin, normal)
	if hit == null:
		return player_cell
	var v: Vector3 = hit
	var gx := clampi(int(round(v.x / CELL_SIZE)), GRID_MIN, GRID_MAX)
	var gz := clampi(int(round(v.z / CELL_SIZE)), GRID_MIN, GRID_MAX)
	return Vector2i(gx, gz)

func _delta_to_cardinal(delta_px: Vector2) -> Vector2i:
	if absf(delta_px.x) >= absf(delta_px.y):
		return Vector2i(1 if delta_px.x >= 0.0 else -1, 0)
	return Vector2i(0, 1 if delta_px.y >= 0.0 else -1)

func _unhandled_input(event: InputEvent) -> void:
	if phase == "menu":
		if event is InputEventKey and event.pressed and not event.echo:
			if event.keycode == KEY_SPACE or event.keycode == KEY_ENTER:
				phase = "playing"
				_push_event("game_start")
		return

	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_R:
			_reset_run(run_seed, true)
			return
		if phase != "playing":
			return
		if event.keycode == KEY_LEFT or event.keycode == KEY_A:
			_try_step(Vector2i(-1, 0))
		elif event.keycode == KEY_RIGHT or event.keycode == KEY_D:
			_try_step(Vector2i(1, 0))
		elif event.keycode == KEY_UP or event.keycode == KEY_W:
			_try_step(Vector2i(0, -1))
		elif event.keycode == KEY_DOWN or event.keycode == KEY_S:
			_try_step(Vector2i(0, 1))
		return

	if phase != "playing":
		return

	if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT:
		if event.pressed:
			_drag_active = true
			_drag_triggered = false
			_drag_start_screen = event.position
			_drag_start_cell = _screen_to_grid(event.position)
		else:
			if _drag_active and not _drag_triggered:
				_handle_tap_cell(_drag_start_cell)
			_drag_active = false
			_drag_triggered = false
	elif event is InputEventMouseMotion and _drag_active and not _drag_triggered:
		var motion_event := event as InputEventMouseMotion
		var delta: Vector2 = motion_event.position - _drag_start_screen
		if delta.length() >= 24.0:
			_drag_triggered = true
			_try_direct_crate_drag(_drag_start_cell, _delta_to_cardinal(delta))
	elif event is InputEventScreenTouch:
		if event.pressed:
			_drag_active = true
			_drag_triggered = false
			_drag_start_screen = event.position
			_drag_start_cell = _screen_to_grid(event.position)
		else:
			if _drag_active and not _drag_triggered:
				_handle_tap_cell(_drag_start_cell)
			_drag_active = false
			_drag_triggered = false
	elif event is InputEventScreenDrag and _drag_active and not _drag_triggered:
		var drag_event := event as InputEventScreenDrag
		var delta: Vector2 = drag_event.position - _drag_start_screen
		if delta.length() >= 22.0:
			_drag_triggered = true
			_try_direct_crate_drag(_drag_start_cell, _delta_to_cardinal(delta))

func _handle_tap_cell(target_cell: Vector2i) -> void:
	var diff := target_cell - player_cell
	if diff == Vector2i.ZERO:
		_try_step(Vector2i(1, 0))
		return
	var step := Vector2i(signi(diff.x), 0) if absi(diff.x) >= absi(diff.y) else Vector2i(0, signi(diff.y))
	_try_step(step)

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
			_apply_visual_tuning()
	var cmd = _web_bridge.consumePendingCommand()
	if typeof(cmd) == TYPE_STRING and str(cmd).length() > 0:
		var cmd_str: String = str(cmd)
		if cmd_str == "start":
			if phase == "menu":
				phase = "playing"
				_push_event("game_start")
		elif cmd_str.begins_with("restart:") or cmd_str.begins_with("reset:"):
			var auto_play := cmd_str.begins_with("restart:")
			var seed_part: String = cmd_str.get_slice(":", 1)
			var next_seed: int = int(seed_part) if seed_part.is_valid_int() else run_seed
			_reset_run(next_seed, auto_play)
			return true
	return false

func _apply_visual_tuning() -> void:
	var zoom := clampf(float(tuning.get("cameraZoom", 1.0)), 0.75, 1.35)
	var glow := clampf(float(tuning.get("roomGlow", 1.1)), 0.4, 1.8)
	if camera != null:
		camera.fov = clampf(42.0 / zoom, 28.0, 62.0)
	if sun_light != null:
		sun_light.light_energy = 1.1 * glow
	_update_plate_material(plate_a_mesh, _find_crate_at(PLATE_CELLS[0]) >= 0, glow)
	_update_plate_material(plate_b_mesh, _find_crate_at(PLATE_CELLS[1]) >= 0, glow)
	if crystal_mesh != null:
		var cmat := crystal_mesh.get_surface_override_material(0) as StandardMaterial3D
		if cmat != null:
			cmat.emission_energy_multiplier = (2.1 if pedestal_unlocked else 0.7) * glow

func _update_plate_material(mesh: MeshInstance3D, lit: bool, glow: float) -> void:
	if mesh == null:
		return
	var mat := mesh.get_surface_override_material(0) as StandardMaterial3D
	if mat == null:
		return
	if lit:
		mat.albedo_color = Color(0.2, 0.88, 0.62, 1.0)
		mat.emission = Color(0.16, 0.9, 0.6, 1.0)
		mat.emission_energy_multiplier = 1.45 * glow
	else:
		mat.albedo_color = Color(0.95, 0.72, 0.18, 1.0)
		mat.emission = Color(0.95, 0.68, 0.16, 1.0)
		mat.emission_energy_multiplier = 0.72 * glow

func _project_node_bounds(world_pos: Vector3, box_w: float, box_h: float) -> Dictionary:
	var vp_size := Vector2(1280.0, 720.0)
	if get_viewport() != null:
		var rect_size := get_viewport().get_visible_rect().size
		if rect_size.x > 0.0 and rect_size.y > 0.0:
			vp_size = rect_size
	if camera == null or camera.is_position_behind(world_pos):
		return {}
	var screen := camera.unproject_position(world_pos)
	var centre := screen / vp_size
	if centre.x < -box_w * 0.5 or centre.x > 1.0 + box_w * 0.5 or centre.y < -box_h * 0.5 or centre.y > 1.0 + box_h * 0.5:
		return {}

	var w := clampf(box_w, 0.02, 0.2)
	var h := clampf(box_h, 0.02, 0.2)
	var x := clampf((screen.x / vp_size.x) - w * 0.5, 0.0, 1.0 - w)
	var y := clampf((screen.y / vp_size.y) - h * 0.5, 0.0, 1.0 - h)
	return {"x": snappedf(x, 0.001), "y": snappedf(y, 0.001), "w": w, "h": h}

func _inspect_mesh(
	object_id: String, label: String, kind: String, mesh: Node3D,
	fallback_pos: Vector3, props: Dictionary, box_size: Vector2 = Vector2.ZERO,
) -> Dictionary:
	var world := mesh.global_position if mesh != null else fallback_pos
	var visible := mesh != null and mesh.is_visible_in_tree()
	var object := {
		"sceneId": SCENE_ID, "objectId": object_id, "kind": kind, "label": label,
		"parentId": "scene-root", "worldPos": {"x": world.x, "y": world.y, "z": world.z},
		"visible": visible, "props": props,
	}
	if visible and box_size != Vector2.ZERO:
		var bounds := _project_node_bounds(world, box_size.x, box_size.y)
		object["visible"] = not bounds.is_empty()
		if not bounds.is_empty():
			object["screenBounds"] = bounds
	return object

func _publish_web_snapshot() -> void:
	if _web_bridge == null:
		return
	var objects: Array = [
		{
			"sceneId": SCENE_ID, "objectId": "scene-root", "kind": "scene", "label": "Puzzle Room 3D",
			"worldPos": {"x": global_position.x, "y": global_position.y, "z": global_position.z},
			"visible": is_visible_in_tree(), "props": {"moves": moves_count, "activePlates": plates_active},
		},
		_inspect_mesh("hero-explorer", "符文探索球", "player", player_mesh, _cell_to_world(player_cell, 0.52),
			{"cellX": player_cell.x, "cellZ": player_cell.y}, Vector2(0.06, 0.08)),
		_inspect_mesh("crate-a", "符文石箱 A", "crate", crate_a_mesh, _cell_to_world(crate_cells[0], 0.56),
			{"cellX": crate_cells[0].x, "cellZ": crate_cells[0].y}, Vector2(0.07, 0.09)),
		_inspect_mesh("crate-b", "符文石箱 B", "crate", crate_b_mesh, _cell_to_world(crate_cells[1], 0.56),
			{"cellX": crate_cells[1].x, "cellZ": crate_cells[1].y}, Vector2(0.07, 0.09)),
		_inspect_mesh("crystal-pedestal", "水晶基座", "goal", crystal_mesh, _cell_to_world(PEDESTAL_CELL, 1.35),
			{"unlocked": pedestal_unlocked}, Vector2(0.07, 0.1)),
		_inspect_mesh("pressure-plate-a", "压力板 A", "prop", plate_a_mesh, _cell_to_world(PLATE_CELLS[0], 0.0),
			{"pressed": crate_cells.has(PLATE_CELLS[0])}),
		_inspect_mesh("pressure-plate-b", "压力板 B", "prop", plate_b_mesh, _cell_to_world(PLATE_CELLS[1], 0.0),
			{"pressed": crate_cells.has(PLATE_CELLS[1])}),
	]
	var playtest_objects: Array = []
	for object in objects:
		if object.has("screenBounds"):
			playtest_objects.append({
				"sceneId": SCENE_ID, "objectId": object["objectId"], "kind": object["kind"],
				"label": object["label"], "screenBounds": object["screenBounds"],
			})
	var snap := {
		"schemaVersion": 1,
		"phase": phase,
		"sceneId": SCENE_ID,
		"tick": tick,
		"seed": run_seed,
		"touchControls": false,
		"metrics": {
			"score": score,
			"movesCount": moves_count,
			"platesActive": plates_active,
			"totalPlates": PLATE_CELLS.size(),
			"pedestalUnlocked": pedestal_unlocked,
			"playerX": player_cell.x,
			"playerZ": player_cell.y,
			"cameraZoom": snappedf(float(tuning.get("cameraZoom", 1.0)), 0.05),
			"roomGlow": snappedf(float(tuning.get("roomGlow", 1.1)), 0.1),
		},
		"recentEvents": recent_events,
		"objects": playtest_objects,
		"inspectorObjects": objects,
	}
	_web_bridge.publishSnapshot(JSON.stringify(snap))

func _physics_process(delta: float) -> void:
	if _poll_web_bridge():
		_publish_web_snapshot()
		return

	if phase == "menu":
		_publish_web_snapshot()
		return

	if phase == "playing":
		tick += 1
		if _move_cooldown > 0.0:
			_move_cooldown = maxf(0.0, _move_cooldown - delta)

	var push_speed := clampf(float(tuning.get("cratePushSpeed", 9.0)), 4.0, 16.0)
	var lerp_weight := clampf(delta * push_speed, 0.05, 1.0)
	if player_mesh != null:
		player_mesh.position = player_mesh.position.lerp(_cell_to_world(player_cell, 0.52), lerp_weight)
	if crate_a_mesh != null:
		crate_a_mesh.position = crate_a_mesh.position.lerp(_cell_to_world(crate_cells[0], 0.56), lerp_weight)
	if crate_b_mesh != null:
		crate_b_mesh.position = crate_b_mesh.position.lerp(_cell_to_world(crate_cells[1], 0.56), lerp_weight)

	if crystal_mesh != null:
		var reduced := bool(tuning.get("reducedMotion", false))
		var base_y := 1.85 if pedestal_unlocked else 1.35
		var bob := 0.0 if reduced else sin(float(tick) * 0.07) * 0.14
		crystal_mesh.position = crystal_mesh.position.lerp(_cell_to_world(PEDESTAL_CELL, base_y + bob), clampf(delta * 6.0, 0.05, 1.0))
		if not reduced:
			crystal_mesh.rotate_y(delta * (2.4 if pedestal_unlocked else 0.75))

	_apply_visual_tuning()
	_publish_web_snapshot()
