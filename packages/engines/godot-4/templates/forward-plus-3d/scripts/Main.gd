extends Node3D

# Press Make Godot 4.7 Forward+ Native High-Craft Starter & Shader Kit
# Dual-profile: Desktop Forward+ (Metal/Vulkan, SSR, SSAO, SDFGI, Volumetric Fog, Planar Mirror)
# with safe Web GL Compatibility fallback and --capture-native-frames GPU verification hook.

const EnvironmentPresetsScript = preload("res://scripts/EnvironmentPresets.gd")
const WET_ASPHALT_SHADER = preload("res://shaders/wet_asphalt.gdshader")
const BUILDING_WINDOW_SHADER = preload("res://shaders/building_window.gdshader")
const HEADLIGHT_BEAM_SHADER = preload("res://shaders/headlight_beam.gdshader")
const NITRO_FLAME_SHADER = preload("res://shaders/nitro_flame.gdshader")

const SCENE_ID := "forward-plus-main"
const ROAD_HALF_WIDTH := 10.5
const ROAD_LENGTH := 420.0

@onready var world_env: WorldEnvironment = $WorldEnvironment
@onready var sun_light: DirectionalLight3D = $DirectionalLight3D
@onready var camera: Camera3D = $Camera3D

var refl_viewport: SubViewport
var refl_camera: Camera3D
var road_mat: ShaderMaterial
var headlight_mats: Array[ShaderMaterial] = []
var nitro_mats: Array[ShaderMaterial] = []
var nitro_cones: Array[MeshInstance3D] = []
var wheel_nodes: Array[Node3D] = []
var front_steer_pivots: Array[Node3D] = []

var car_root: Node3D
var car_body_tilt: Node3D
var hud_label: Label

var tuning := {
	"wetness": 0.9,
	"exposure": 1.1,
	"bloomIntensity": 0.8,
	"cruiseSpeed": 200.0,
	"reducedMotion": false,
}

var active_preset: String = EnvironmentPresetsScript.PRESET_NIGHT_NEON
var active_cam_mode: int = 0 # 0=chase, 1=showcase, 2=nitro
var phase := "menu"
var run_seed := 42
var tick := 0
var score := 0
var sim_time := 0.0
var distance_meters := 0.0
var car_x := 2.6
var car_z := -36.0
var car_yaw := 0.0
var steer_angle := 0.0
var car_speed_kmh := 200.0
var boost_charge := 1.0
var is_drifting := false
var is_nitro := false
var nitro_triggered := false
var recent_events: Array[String] = []
var selected_object_id := ""

var _web_bridge = null
var _capture_out_dir := ""
var _capture_warmup_frames := 14
var _capture_in_progress := false

func _ready() -> void:
	_parse_cli_args()
	_load_config_json()
	_init_web_bridge()
	_apply_environment_preset(active_preset)
	_setup_planar_reflection()
	_build_road_corridor()
	_build_city_skyline()
	_build_hero_gt_car()
	_build_minimal_hud()
	_sync_car_and_camera(0.016, true)
	_log_gpu_telemetry()
	_publish_web_snapshot()

	if _capture_out_dir != "":
		phase = "playing"
		_capture_in_progress = true
		call_deferred("_run_native_frame_capture")

func _parse_cli_args() -> void:
	var user_args := OS.get_cmdline_user_args()
	var i := 0
	while i < user_args.size():
		var arg := str(user_args[i])
		if arg == "--capture-native-frames" and i + 1 < user_args.size():
			_capture_out_dir = str(user_args[i + 1]).strip_edges()
			i += 2
			continue
		elif arg.begins_with("--capture-native-frames="):
			_capture_out_dir = arg.substr("--capture-native-frames=".length()).strip_edges()
		elif arg == "--preset" and i + 1 < user_args.size():
			active_preset = EnvironmentPresetsScript.normalize_preset(str(user_args[i + 1]))
			i += 2
			continue
		elif arg.begins_with("--preset="):
			active_preset = EnvironmentPresetsScript.normalize_preset(arg.substr("--preset=".length()))
		elif arg.begins_with("--warmup-frames="):
			var parsed := arg.substr("--warmup-frames=".length())
			if parsed.is_valid_int():
				_capture_warmup_frames = clampi(int(parsed), 2, 60)
		i += 1

func _log_gpu_telemetry() -> void:
	var info: Dictionary = EnvironmentPresetsScript.collect_gpu_info(active_preset)
	print("[PRESSMAKE_GPU] " + JSON.stringify(info))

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

func _init_web_bridge() -> void:
	if not OS.has_feature("web"):
		return
	_web_bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")
	if _web_bridge == null:
		return
	var seed_str := str(_web_bridge.getInitialSeedStr())
	if seed_str.is_valid_int():
		run_seed = int(seed_str)

func _apply_environment_preset(preset_name: String) -> void:
	active_preset = EnvironmentPresetsScript.normalize_preset(preset_name)
	var opts := {
		"exposure": float(tuning.get("exposure", 1.12)),
		"bloom_intensity": float(tuning.get("bloomIntensity", 0.78)),
		"enable_sdfgi": true,
		"enable_volumetric_fog": true,
		"enable_ssil": true,
	}
	EnvironmentPresetsScript.apply_preset(world_env, sun_light, active_preset, opts)
	if road_mat != null:
		var w := clampf(float(tuning.get("wetness", 0.92)), 0.0, 1.0)
		road_mat.set_shader_parameter("wetness", w if active_preset == EnvironmentPresetsScript.PRESET_NIGHT_NEON else w * 0.42)
		road_mat.set_shader_parameter("underglow_strength", 0.68 if active_preset == EnvironmentPresetsScript.PRESET_NIGHT_NEON else 0.12)

func _setup_planar_reflection() -> void:
	if not EnvironmentPresetsScript.is_forward_plus_active():
		return
	refl_viewport = SubViewport.new()
	refl_viewport.name = "PlanarReflectionViewport"
	refl_viewport.size = Vector2i(768, 432)
	refl_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	refl_viewport.msaa_3d = Viewport.MSAA_2X
	refl_viewport.world_3d = get_viewport().world_3d
	add_child(refl_viewport)

	refl_camera = Camera3D.new()
	refl_camera.name = "PlanarReflectionCamera"
	refl_camera.cull_mask = 1
	refl_camera.near = 0.2
	refl_camera.far = 420.0
	refl_camera.fov = 54.0
	refl_viewport.add_child(refl_camera)

func _build_road_corridor() -> void:
	road_mat = ShaderMaterial.new()
	road_mat.shader = WET_ASPHALT_SHADER
	road_mat.set_shader_parameter("use_pbr_textures", false)
	road_mat.set_shader_parameter("road_half_width", ROAD_HALF_WIDTH)
	road_mat.set_shader_parameter("wetness", clampf(float(tuning.get("wetness", 0.92)), 0.0, 1.0))
	road_mat.set_shader_parameter("puddle_coverage", 0.64)
	if refl_viewport != null:
		road_mat.set_shader_parameter("use_planar_reflection", true)
		road_mat.set_shader_parameter("planar_refl_tex", refl_viewport.get_texture())
		road_mat.set_shader_parameter("planar_refl_strength", 0.78)

	var road_mesh := PlaneMesh.new()
	road_mesh.size = Vector2(ROAD_HALF_WIDTH * 2.0, ROAD_LENGTH)
	road_mesh.subdivide_width = 8
	road_mesh.subdivide_depth = 64
	var road_node := MeshInstance3D.new()
	road_node.name = "WetAsphaltRoad"
	road_node.mesh = road_mesh
	road_node.material_override = road_mat
	road_node.position = Vector3(0.0, 0.0, -140.0)
	road_node.layers = 2 # Exclude road from planar mirror camera
	add_child(road_node)

	var curb_mat := StandardMaterial3D.new()
	curb_mat.albedo_color = Color(0.11, 0.14, 0.20)
	curb_mat.roughness = 0.42
	curb_mat.metallic = 0.25
	var rail_glow := StandardMaterial3D.new()
	rail_glow.albedo_color = Color(0.10, 0.76, 1.0)
	rail_glow.emission_enabled = true
	rail_glow.emission = Color(0.08, 0.74, 1.0)
	rail_glow.emission_energy_multiplier = 2.6

	for side: float in [-1.0, 1.0]:
		var curb := MeshInstance3D.new()
		var curb_box := BoxMesh.new()
		curb_box.size = Vector3(2.8, 0.34, ROAD_LENGTH)
		curb.mesh = curb_box
		curb.material_override = curb_mat
		curb.position = Vector3(side * (ROAD_HALF_WIDTH + 1.4), 0.17, -140.0)
		add_child(curb)

		var rail := MeshInstance3D.new()
		var rail_box := BoxMesh.new()
		rail_box.size = Vector3(0.09, 0.08, ROAD_LENGTH)
		rail.mesh = rail_box
		rail.material_override = rail_glow
		rail.position = Vector3(side * (ROAD_HALF_WIDTH + 0.12), 0.72, -140.0)
		add_child(rail)

	# Overhead expressway arc lamps driving Forward+ volumetric light shafts & wet specular streaks
	var pole_mat := StandardMaterial3D.new()
	pole_mat.albedo_color = Color(0.09, 0.11, 0.16)
	pole_mat.metallic = 0.75
	pole_mat.roughness = 0.32
	for idx in range(10):
		var z_pos := 16.0 - float(idx) * 28.0
		var warm := (idx % 2 == 0)
		var lamp_col := Color(1.0, 0.68, 0.28) if warm else Color(0.28, 0.80, 1.0)
		var lamp_mat := StandardMaterial3D.new()
		lamp_mat.albedo_color = lamp_col
		lamp_mat.emission_enabled = true
		lamp_mat.emission = lamp_col
		lamp_mat.emission_energy_multiplier = 4.2

		for side: float in [-1.0, 1.0]:
			var post := MeshInstance3D.new()
			var post_cyl := CylinderMesh.new()
			post_cyl.top_radius = 0.11
			post_cyl.bottom_radius = 0.16
			post_cyl.height = 9.2
			post.mesh = post_cyl
			post.material_override = pole_mat
			post.position = Vector3(side * (ROAD_HALF_WIDTH + 0.6), 4.6, z_pos)
			add_child(post)

			var arm := MeshInstance3D.new()
			var arm_box := BoxMesh.new()
			arm_box.size = Vector3(3.6, 0.16, 0.20)
			arm.mesh = arm_box
			arm.material_override = pole_mat
			arm.position = Vector3(side * (ROAD_HALF_WIDTH - 1.1), 9.0, z_pos)
			add_child(arm)

			var head := MeshInstance3D.new()
			var head_box := BoxMesh.new()
			head_box.size = Vector3(1.1, 0.12, 0.36)
			head.mesh = head_box
			head.material_override = lamp_mat
			head.position = Vector3(side * (ROAD_HALF_WIDTH - 2.3), 8.88, z_pos)
			add_child(head)

		if idx < 6:
			var spot := SpotLight3D.new()
			spot.light_color = lamp_col
			spot.light_energy = 7.5
			spot.light_volumetric_fog_energy = 6.5
			spot.spot_range = 24.0
			spot.spot_angle = 58.0
			spot.position = Vector3(0.0, 8.7, z_pos)
			spot.rotation_degrees = Vector3(-90.0, 0.0, 0.0)
			add_child(spot)

func _build_city_skyline() -> void:
	# Architectural mullioned glass towers with recessed setbacks & neon crowns (zero flat pastel cubes)
	var win_warm := ShaderMaterial.new()
	win_warm.shader = BUILDING_WINDOW_SHADER
	win_warm.set_shader_parameter("glow_color", Color(0.96, 0.64, 0.26))
	win_warm.set_shader_parameter("alt_color", Color(0.28, 0.74, 1.0))
	win_warm.set_shader_parameter("emission_strength", 1.25)
	win_warm.set_shader_parameter("room_density", 0.54)

	var win_cool := ShaderMaterial.new()
	win_cool.shader = BUILDING_WINDOW_SHADER
	win_cool.set_shader_parameter("glow_color", Color(0.26, 0.76, 1.0))
	win_cool.set_shader_parameter("alt_color", Color(0.98, 0.42, 0.68))
	win_cool.set_shader_parameter("emission_strength", 1.18)
	win_cool.set_shader_parameter("room_density", 0.48)

	var trim_colors := [
		Color(0.06, 0.82, 1.0),
		Color(1.0, 0.22, 0.54),
		Color(1.0, 0.68, 0.14),
	]

	var rng := RandomNumberGenerator.new()
	rng.seed = run_seed + 701
	for idx in range(12):
		var z_pos := 12.0 - float(idx) * 24.0
		for side: float in [-1.0, 1.0]:
			var width := rng.randf_range(10.0, 16.0)
			var depth := rng.randf_range(12.0, 18.0)
			var height := rng.randf_range(28.0, 68.0)
			var x_pos: float = side * (ROAD_HALF_WIDTH + 3.2 + width * 0.5 + rng.randf_range(0.0, 3.0))
			var mat := win_warm if ((idx + int(side > 0.0)) % 2 == 0) else win_cool

			var tower := MeshInstance3D.new()
			var tbox := BoxMesh.new()
			tbox.size = Vector3(width, height, depth)
			tower.mesh = tbox
			tower.material_override = mat
			tower.position = Vector3(x_pos, height * 0.5 - 0.5, z_pos)
			add_child(tower)

			# Stepped architectural crown + glowing roof cornice
			var crown := MeshInstance3D.new()
			var cbox := BoxMesh.new()
			cbox.size = Vector3(width * 0.72, height * 0.18, depth * 0.72)
			crown.mesh = cbox
			crown.material_override = mat
			crown.position = Vector3(x_pos, height + height * 0.09 - 0.5, z_pos)
			add_child(crown)

			var trim_col: Color = trim_colors[(idx + int(side > 0.0)) % trim_colors.size()]
			var trim_mat := StandardMaterial3D.new()
			trim_mat.albedo_color = trim_col
			trim_mat.emission_enabled = true
			trim_mat.emission = trim_col
			trim_mat.emission_energy_multiplier = 3.2

			var band := MeshInstance3D.new()
			var bbox := BoxMesh.new()
			bbox.size = Vector3(width + 0.35, 0.35, depth + 0.35)
			band.mesh = bbox
			band.material_override = trim_mat
			band.position = Vector3(x_pos, height - 1.2, z_pos)
			add_child(band)

func _build_hero_gt_car() -> void:
	car_root = Node3D.new()
	car_root.name = "HeroGTCar"
	add_child(car_root)

	car_body_tilt = Node3D.new()
	car_body_tilt.name = "ChassisBody"
	car_root.add_child(car_body_tilt)

	var paint_mat := StandardMaterial3D.new()
	paint_mat.albedo_color = Color(0.24, 0.44, 0.76)
	paint_mat.metallic = 0.56
	paint_mat.roughness = 0.20
	paint_mat.clearcoat_enabled = true
	paint_mat.clearcoat = 1.0
	paint_mat.clearcoat_roughness = 0.04

	var glass_mat := StandardMaterial3D.new()
	glass_mat.albedo_color = Color(0.03, 0.05, 0.09)
	glass_mat.metallic = 0.2
	glass_mat.roughness = 0.05
	glass_mat.clearcoat_enabled = true
	glass_mat.clearcoat = 1.0

	var carbon_mat := StandardMaterial3D.new()
	carbon_mat.albedo_color = Color(0.05, 0.06, 0.08)
	carbon_mat.metallic = 0.35
	carbon_mat.roughness = 0.32

	var tail_mat := StandardMaterial3D.new()
	tail_mat.albedo_color = Color(1.0, 0.06, 0.10)
	tail_mat.emission_enabled = true
	tail_mat.emission = Color(1.0, 0.08, 0.12)
	tail_mat.emission_energy_multiplier = 4.6

	var head_mat := StandardMaterial3D.new()
	head_mat.albedo_color = Color(0.88, 0.96, 1.0)
	head_mat.emission_enabled = true
	head_mat.emission = Color(0.82, 0.94, 1.0)
	head_mat.emission_energy_multiplier = 4.8

	# Sculpted low-slung widebody GT hull + tapered cockpit + carbon splitter & swan-neck wing
	var lower_body := MeshInstance3D.new()
	var lb_mesh := BoxMesh.new()
	lb_mesh.size = Vector3(1.94, 0.56, 4.42)
	lower_body.mesh = lb_mesh
	lower_body.material_override = paint_mat
	lower_body.position = Vector3(0.0, 0.58, 0.0)
	car_body_tilt.add_child(lower_body)

	var hood_wedge := MeshInstance3D.new()
	var hw_mesh := BoxMesh.new()
	hw_mesh.size = Vector3(1.80, 0.24, 1.55)
	hood_wedge.mesh = hw_mesh
	hood_wedge.material_override = paint_mat
	hood_wedge.position = Vector3(0.0, 0.84, -1.28)
	hood_wedge.rotation_degrees = Vector3(9.0, 0.0, 0.0)
	car_body_tilt.add_child(hood_wedge)

	var cabin := MeshInstance3D.new()
	var cab_mesh := BoxMesh.new()
	cab_mesh.size = Vector3(1.42, 0.44, 1.92)
	cabin.mesh = cab_mesh
	cabin.material_override = glass_mat
	cabin.position = Vector3(0.0, 1.04, 0.12)
	car_body_tilt.add_child(cabin)

	var splitter := MeshInstance3D.new()
	var sp_mesh := BoxMesh.new()
	sp_mesh.size = Vector3(2.00, 0.08, 4.56)
	splitter.mesh = sp_mesh
	splitter.material_override = carbon_mat
	splitter.position = Vector3(0.0, 0.27, 0.02)
	car_body_tilt.add_child(splitter)

	var wing_blade := MeshInstance3D.new()
	var wb_mesh := BoxMesh.new()
	wb_mesh.size = Vector3(1.92, 0.05, 0.34)
	wing_blade.mesh = wb_mesh
	wing_blade.material_override = carbon_mat
	wing_blade.position = Vector3(0.0, 1.24, 2.02)
	wing_blade.rotation_degrees = Vector3(-6.0, 0.0, 0.0)
	car_body_tilt.add_child(wing_blade)

	for sx: float in [-0.56, 0.56]:
		var strut := MeshInstance3D.new()
		var st_mesh := BoxMesh.new()
		st_mesh.size = Vector3(0.05, 0.42, 0.16)
		strut.mesh = st_mesh
		strut.material_override = carbon_mat
		strut.position = Vector3(sx, 1.02, 1.96)
		car_body_tilt.add_child(strut)

	# Full-width HDR crimson LED taillight blade
	var taillight := MeshInstance3D.new()
	var tl_mesh := BoxMesh.new()
	tl_mesh.size = Vector3(1.76, 0.09, 0.06)
	taillight.mesh = tl_mesh
	taillight.material_override = tail_mat
	taillight.position = Vector3(0.0, 0.72, 2.22)
	car_body_tilt.add_child(taillight)

	# Twin cold-white LED headlight blades + real SpotLight3D + soft Fresnel volumetric headlight beams
	for sx: float in [-0.66, 0.66]:
		var h_blade := MeshInstance3D.new()
		var hb_mesh := BoxMesh.new()
		hb_mesh.size = Vector3(0.42, 0.08, 0.08)
		h_blade.mesh = hb_mesh
		h_blade.material_override = head_mat
		h_blade.position = Vector3(sx, 0.64, -2.21)
		car_body_tilt.add_child(h_blade)

		var spot := SpotLight3D.new()
		spot.light_color = Color(0.84, 0.94, 1.0)
		spot.light_energy = 11.0
		spot.light_volumetric_fog_energy = 18.0
		spot.spot_range = 42.0
		spot.spot_angle = 30.0
		spot.position = Vector3(sx, 0.64, -2.24)
		spot.rotation_degrees = Vector3(-4.0, 0.0, 0.0)
		car_body_tilt.add_child(spot)

		var beam_mat := ShaderMaterial.new()
		beam_mat.shader = HEADLIGHT_BEAM_SHADER
		beam_mat.set_shader_parameter("intensity", 0.18)
		headlight_mats.append(beam_mat)

		var beam := MeshInstance3D.new()
		var cone := CylinderMesh.new()
		cone.top_radius = 0.14
		cone.bottom_radius = 1.65
		cone.height = 11.5
		cone.cap_top = false
		cone.cap_bottom = false
		beam.mesh = cone
		beam.material_override = beam_mat
		beam.position = Vector3(sx, 0.54, -8.0)
		beam.rotation_degrees = Vector3(88.0, 0.0, 0.0)
		car_body_tilt.add_child(beam)

	# Center triple exhaust with HDR cobalt Mach-diamond nitro plasma cones
	for ex: float in [-0.17, 0.0, 0.17]:
		var flame_mat := ShaderMaterial.new()
		flame_mat.shader = NITRO_FLAME_SHADER
		flame_mat.set_shader_parameter("intensity", 0.0)
		nitro_mats.append(flame_mat)

		var flame := MeshInstance3D.new()
		var fcone := CylinderMesh.new()
		fcone.top_radius = 0.085
		fcone.bottom_radius = 0.014
		fcone.height = 1.95
		fcone.cap_top = false
		fcone.cap_bottom = false
		flame.mesh = fcone
		flame.material_override = flame_mat
		flame.position = Vector3(ex, 0.36, 3.22)
		flame.rotation_degrees = Vector3(-90.0, 0.0, 0.0)
		flame.visible = false
		car_body_tilt.add_child(flame)
		nitro_cones.append(flame)

	# 4 Grounded wheels strictly planted at Y = 0.0 (radius = 0.35m)
	var tire_mat := StandardMaterial3D.new()
	tire_mat.albedo_color = Color(0.04, 0.045, 0.055)
	tire_mat.roughness = 0.62
	var rim_mat := StandardMaterial3D.new()
	rim_mat.albedo_color = Color(0.74, 0.78, 0.85)
	rim_mat.metallic = 0.88
	rim_mat.roughness = 0.22

	var wheel_offsets := [
		[Vector3(-0.92, 0.35, -1.36), true],
		[Vector3(0.92, 0.35, -1.36), true],
		[Vector3(-0.92, 0.35, 1.38), false],
		[Vector3(0.92, 0.35, 1.38), false],
	]
	for entry in wheel_offsets:
		var pivot := Node3D.new()
		pivot.position = entry[0]
		car_root.add_child(pivot)
		if entry[1]:
			front_steer_pivots.append(pivot)

		var spin := Node3D.new()
		pivot.add_child(spin)
		wheel_nodes.append(spin)

		var tire := MeshInstance3D.new()
		var tcyl := CylinderMesh.new()
		tcyl.top_radius = 0.35
		tcyl.bottom_radius = 0.35
		tcyl.height = 0.30
		tire.mesh = tcyl
		tire.material_override = tire_mat
		tire.rotation_degrees = Vector3(0.0, 0.0, 90.0)
		spin.add_child(tire)

		var rim := MeshInstance3D.new()
		var rcyl := CylinderMesh.new()
		rcyl.top_radius = 0.23
		rcyl.bottom_radius = 0.23
		rcyl.height = 0.32
		rim.mesh = rcyl
		rim.material_override = rim_mat
		rim.rotation_degrees = Vector3(0.0, 0.0, 90.0)
		spin.add_child(rim)

func _build_minimal_hud() -> void:
	var layer := CanvasLayer.new()
	layer.name = "HudLayer"
	add_child(layer)

	hud_label = Label.new()
	hud_label.position = Vector2(18, 14)
	hud_label.add_theme_color_override("font_color", Color(0.88, 0.95, 1.0, 0.92))
	hud_label.add_theme_font_size_override("font_size", 14)
	layer.add_child(hud_label)

func _push_event(ev: String) -> void:
	recent_events.append(ev)
	if recent_events.size() > 24:
		recent_events = recent_events.slice(recent_events.size() - 24)

func _reset_run(next_seed: int, auto_play: bool) -> void:
	run_seed = next_seed
	phase = "playing" if auto_play else "menu"
	tick = 0
	score = 0
	distance_meters = 0.0
	car_x = 2.6
	car_z = -36.0
	car_yaw = 0.0
	steer_angle = 0.0
	car_speed_kmh = float(tuning.get("cruiseSpeed", 195.0))
	boost_charge = 1.0
	is_drifting = false
	is_nitro = false
	nitro_triggered = false
	active_cam_mode = 0
	recent_events = ["game_restart"] if auto_play else []
	_sync_car_and_camera(0.016, true)

func _sync_car_and_camera(delta: float, snap_cam: bool) -> void:
	if car_root == null:
		return
	car_root.position = Vector3(car_x, 0.0, car_z)
	car_root.rotation = Vector3(0.0, car_yaw, 0.0)

	for pivot in front_steer_pivots:
		pivot.rotation = Vector3(0.0, steer_angle, 0.0)
	var wheel_omega := (car_speed_kmh / 3.6) / 0.35
	for w in wheel_nodes:
		w.rotate_x(-wheel_omega * delta)

	var nitro_vis := is_nitro or active_cam_mode == 2
	var nitro_level := 1.0 if nitro_vis else 0.0
	for i in range(nitro_cones.size()):
		nitro_cones[i].visible = nitro_vis
		nitro_mats[i].set_shader_parameter("intensity", nitro_level)
		nitro_mats[i].set_shader_parameter("sim_time", sim_time)
	for hmat in headlight_mats:
		hmat.set_shader_parameter("sim_time", sim_time)
		hmat.set_shader_parameter("intensity", 0.18 if active_preset == EnvironmentPresetsScript.PRESET_NIGHT_NEON else 0.05)

	if road_mat != null:
		road_mat.set_shader_parameter("sim_time", sim_time)
		road_mat.set_shader_parameter("car_pos", car_root.position)
		road_mat.set_shader_parameter("car_forward", -car_root.global_transform.basis.z)
		road_mat.set_shader_parameter("nitro_glow_strength", 0.95 if nitro_vis else 0.0)
		road_mat.set_shader_parameter("brake_glow_strength", 0.65 if is_drifting else 0.38)

	var cpos := car_root.position
	var target_pos := cpos + Vector3(0.55, 2.05, 6.4)
	var look_at_pos := cpos + Vector3(0.0, 0.95, -18.0)
	var target_fov := 54.0
	match active_cam_mode:
		1: # Low 3/4 Showroom Showcase
			target_pos = cpos + Vector3(-4.2, 1.15, -4.9)
			look_at_pos = cpos + Vector3(0.6, 0.72, 1.2)
			target_fov = 46.0
		2: # Wide-FOV Nitro Chase
			target_pos = cpos + Vector3(-0.7, 1.35, 5.4)
			look_at_pos = cpos + Vector3(0.0, 0.85, -22.0)
			target_fov = 65.0

	if camera != null:
		if snap_cam:
			camera.global_position = target_pos
			camera.fov = target_fov
		else:
			var alpha := clampf(delta * 7.0, 0.0, 1.0)
			camera.global_position = camera.global_position.lerp(target_pos, alpha)
			camera.fov = lerpf(camera.fov, target_fov, alpha)
		camera.look_at(look_at_pos, Vector3.UP)
		if refl_camera != null:
			var mp := camera.global_position
			refl_camera.global_position = Vector3(mp.x, -mp.y, mp.z)
			refl_camera.fov = camera.fov
			refl_camera.look_at(Vector3(look_at_pos.x, -look_at_pos.y, look_at_pos.z), Vector3.UP)

	if hud_label != null:
		var renderer := EnvironmentPresetsScript.current_rendering_method()
		hud_label.text = "PRESSMAKE FORWARD+ | %s | %s | %d KM/H | [WASD] Drive [Shift/X] Nitro [P] Preset [1-3] Cam" % [
			renderer.to_upper(),
			active_preset.to_upper(),
			int(car_speed_kmh),
		]

func _poll_web_bridge() -> bool:
	if _web_bridge == null:
		return false
	var raw_patch = _web_bridge.consumePendingPatch()
	if typeof(raw_patch) == TYPE_STRING and raw_patch.length() > 2:
		var parsed = JSON.parse_string(raw_patch)
		if typeof(parsed) == TYPE_DICTIONARY and parsed.size() > 0:
			for k in parsed.keys():
				tuning[k] = parsed[k]
			_apply_environment_preset(active_preset)
	var cmd = _web_bridge.consumePendingCommand()
	if typeof(cmd) == TYPE_STRING and str(cmd).length() > 0:
		var cmd_str := str(cmd)
		if cmd_str == "start":
			if phase == "menu":
				phase = "playing"
				_push_event("game_start")
		elif cmd_str.begins_with("restart:") or cmd_str.begins_with("reset:"):
			var auto_play := cmd_str.begins_with("restart:")
			var seed_part := cmd_str.get_slice(":", 1)
			var next_seed := int(seed_part) if seed_part.is_valid_int() else run_seed
			_reset_run(next_seed, auto_play)
			return true
	return false

func _publish_web_snapshot() -> void:
	if _web_bridge == null:
		return
	var gpu_info: Dictionary = EnvironmentPresetsScript.collect_gpu_info(active_preset)
	var snap := {
		"schemaVersion": 1,
		"phase": phase,
		"sceneId": SCENE_ID,
		"tick": tick,
		"seed": run_seed,
		"metrics": {
			"distanceMeters": snappedf(distance_meters, 0.01),
			"nitroTriggered": nitro_triggered,
			"speedKmh": int(car_speed_kmh),
			"boostCharge": snappedf(boost_charge, 0.01),
			"playerX": snappedf(car_x, 0.01),
			"playerZ": snappedf(car_z, 0.01),
			"postProcessActive": bool(gpu_info.get("forwardPlusActive", false)),
			"iblLoaded": world_env != null and world_env.environment != null and world_env.environment.sky != null,
			"lookPreset": active_preset,
			"rendererMethod": gpu_info.get("rendererMethod", ""),
			"heroAssetKind": "procedural-hero",
		},
		"recentEvents": recent_events,
		"objects": [],
		"inspectorObjects": [],
	}
	_web_bridge.publishSnapshot(JSON.stringify(snap))

func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		match event.keycode:
			KEY_1: active_cam_mode = 0
			KEY_2: active_cam_mode = 1
			KEY_3: active_cam_mode = 2
			KEY_P, KEY_TAB:
				var next := EnvironmentPresetsScript.PRESET_GOLDEN_COAST if active_preset == EnvironmentPresetsScript.PRESET_NIGHT_NEON else EnvironmentPresetsScript.PRESET_NIGHT_NEON
				_apply_environment_preset(next)
				_push_event("preset_switched")
			KEY_R:
				_reset_run(run_seed, true)
			KEY_ENTER, KEY_SPACE:
				if phase == "menu":
					phase = "playing"
					_push_event("game_start")
			KEY_ESCAPE:
				if not OS.has_feature("web"):
					get_tree().quit(0)

func _physics_process(delta: float) -> void:
	sim_time += delta
	if _poll_web_bridge():
		_publish_web_snapshot()
		return

	if _capture_in_progress:
		_sync_car_and_camera(delta, true)
		return

	var touch_mask := 0
	if _web_bridge != null:
		touch_mask = int(_web_bridge.getTouchMask())

	var steer_in := 0.0
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT) or (touch_mask & 1) != 0:
		steer_in += 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT) or (touch_mask & 2) != 0:
		steer_in -= 1.0

	var throttle := 0.0
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP) or (touch_mask & 4) != 0:
		throttle += 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		throttle -= 1.0

	if phase == "menu":
		if steer_in != 0.0 or throttle != 0.0:
			phase = "playing"
			_push_event("game_start")
		else:
			_sync_car_and_camera(delta, false)
			_publish_web_snapshot()
			return

	tick += 1
	var base_cruise := clampf(float(tuning.get("cruiseSpeed", 195.0)), 80.0, 320.0)
	is_drifting = Input.is_key_pressed(KEY_SPACE) and car_speed_kmh > 70.0
	var want_nitro := (Input.is_key_pressed(KEY_SHIFT) or Input.is_key_pressed(KEY_X) or (touch_mask & 4) != 0) and boost_charge > 0.05
	if want_nitro and not is_nitro:
		nitro_triggered = true
		_push_event("nitro_ignite")
	is_nitro = want_nitro

	var target_speed := base_cruise
	if throttle > 0.0:
		target_speed = minf(320.0, base_cruise + 65.0)
	elif throttle < 0.0:
		target_speed = 65.0
	if is_nitro:
		target_speed = 340.0
		boost_charge = maxf(0.0, boost_charge - delta * 0.24)
	else:
		boost_charge = minf(1.0, boost_charge + delta * (0.14 if is_drifting else 0.05))

	car_speed_kmh = lerpf(car_speed_kmh, target_speed, clampf(delta * 2.5, 0.0, 1.0))
	var dz := (car_speed_kmh / 3.6) * delta
	distance_meters += dz
	score = int(distance_meters)
	car_z -= dz
	if car_z < -210.0:
		car_z += 168.0

	car_x = clampf(car_x - steer_in * delta * 8.2, -ROAD_HALF_WIDTH + 2.2, ROAD_HALF_WIDTH - 2.2)
	var target_yaw := steer_in * (deg_to_rad(22.0) if is_drifting else deg_to_rad(7.5))
	car_yaw = lerpf(car_yaw, target_yaw, clampf(delta * 6.5, 0.0, 1.0))
	steer_angle = lerpf(steer_angle, -car_yaw if is_drifting else steer_in * 0.32, clampf(delta * 8.0, 0.0, 1.0))

	_sync_car_and_camera(delta, false)
	_publish_web_snapshot()

func _run_native_frame_capture() -> void:
	var out_dir := _capture_out_dir
	if not EnvironmentPresetsScript.is_forward_plus_active():
		push_error("[PRESSMAKE_CAPTURE_ERROR] Native Forward+ is unavailable")
		get_tree().quit(1)
		return
	var mkdir_err := DirAccess.make_dir_recursive_absolute(out_dir)
	if mkdir_err != OK:
		push_error("[PRESSMAKE_CAPTURE_ERROR] Cannot create capture directory: %s" % error_string(mkdir_err))
		get_tree().quit(1)
		return

	var shots := [
		{"cam": 0, "nitro": false, "file": "frame-01-chase.png"},
		{"cam": 2, "nitro": true, "file": "frame-02-nitro.png"},
	]

	for entry in shots:
		active_cam_mode = int(entry["cam"])
		is_nitro = bool(entry["nitro"])
		_sync_car_and_camera(0.016, true)
		for _f in range(_capture_warmup_frames):
			await get_tree().process_frame
		await RenderingServer.frame_post_draw
		var frame_name := str(entry["file"])
		var texture := get_viewport().get_texture()
		var img := texture.get_image()
		if img == null or img.is_empty():
			push_error("[PRESSMAKE_CAPTURE_ERROR] Empty viewport image: " + frame_name)
			get_tree().quit(1)
			return
		var err := img.save_png(out_dir.path_join(frame_name))
		if err != OK:
			push_error("[PRESSMAKE_CAPTURE_ERROR] Cannot save %s: %s" % [frame_name, error_string(err)])
			get_tree().quit(1)
			return
		print("[PRESSMAKE_CAPTURE] " + JSON.stringify({
			"file": frame_name,
			"width": texture.get_width(),
			"height": texture.get_height(),
		}))

	get_tree().quit(0)
