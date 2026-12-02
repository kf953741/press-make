class_name EnvironmentPresets
extends RefCounted

# Reusable Godot 4.7 Forward+ WorldEnvironment & DirectionalLight3D preset builder.
# Supports "night-neon" and "golden-coast" with ACES Filmic, selective HDR Glow,
# SSAO, SSR, and optional SDFGI + 3D Volumetric Fog, gracefully falling back when
# exported to Web (gl_compatibility) or executed headless.

const PRESET_NIGHT_NEON := "night-neon"
const PRESET_GOLDEN_COAST := "golden-coast"
const VALID_PRESETS := [PRESET_NIGHT_NEON, PRESET_GOLDEN_COAST]

static func normalize_preset(preset_name: String) -> String:
	var key := preset_name.strip_edges().to_lower()
	if key == PRESET_GOLDEN_COAST:
		return PRESET_GOLDEN_COAST
	return PRESET_NIGHT_NEON

static func current_rendering_method() -> String:
	if RenderingServer.has_method("get_current_rendering_method"):
		return str(RenderingServer.call("get_current_rendering_method"))
	return ""

static func is_forward_plus_active() -> bool:
	if DisplayServer.get_name() == "headless":
		return false
	if OS.has_feature("web"):
		return false
	var method := current_rendering_method()
	return method == "forward_plus"

static func collect_gpu_info(preset_name: String = PRESET_NIGHT_NEON) -> Dictionary:
	var ver := Engine.get_version_info()
	var version_str := "%d.%d.%d" % [int(ver.get("major", 4)), int(ver.get("minor", 0)), int(ver.get("patch", 0))]
	var method := current_rendering_method()
	var driver := ""
	if RenderingServer.has_method("get_current_rendering_driver_name"):
		driver = str(RenderingServer.call("get_current_rendering_driver_name"))
	var adapter := RenderingServer.get_video_adapter_name()
	var vendor := RenderingServer.get_video_adapter_vendor()
	return {
		"rendererMethod": method,
		"driverName": driver,
		"adapterName": adapter,
		"adapterVendor": vendor,
		"displayServer": DisplayServer.get_name(),
		"godotVersion": version_str,
		"forwardPlusActive": is_forward_plus_active(),
		"preset": normalize_preset(preset_name),
	}

static func build_environment(preset_name: String = PRESET_NIGHT_NEON, opts: Dictionary = {}) -> Environment:
	var preset := normalize_preset(preset_name)
	var forward_plus := is_forward_plus_active()
	var web_preview := OS.has_feature("web")
	var enable_sdfgi := bool(opts.get("enable_sdfgi", true)) and forward_plus
	var enable_volumetric_fog := bool(opts.get("enable_volumetric_fog", true)) and forward_plus
	var enable_ssil := bool(opts.get("enable_ssil", true)) and forward_plus
	var exposure_scale := clampf(float(opts.get("exposure", 1.12)), 0.5, 2.2)
	var bloom_scale := clampf(float(opts.get("bloom_intensity", 0.78)), 0.1, 2.0)
	var panorama_tex = opts.get("panorama_hdr", null)

	var sky := Sky.new()
	if panorama_tex is Texture2D:
		var pano := PanoramaSkyMaterial.new()
		pano.panorama = panorama_tex
		pano.energy_multiplier = 1.15 if preset == PRESET_NIGHT_NEON else 1.25
		sky.sky_material = pano
	else:
		var proc_sky := ProceduralSkyMaterial.new()
		if preset == PRESET_GOLDEN_COAST:
			proc_sky.sky_top_color = Color(0.14, 0.34, 0.66)
			proc_sky.sky_horizon_color = Color(0.98, 0.62, 0.34)
			proc_sky.sky_curve = 0.24
			proc_sky.ground_bottom_color = Color(0.10, 0.14, 0.20)
			proc_sky.ground_horizon_color = Color(0.76, 0.52, 0.36)
			proc_sky.sun_angle_max = 18.0
			proc_sky.sun_curve = 0.12
		else:
			proc_sky.sky_top_color = Color(0.035, 0.065, 0.13) if web_preview else Color(0.014, 0.028, 0.068)
			proc_sky.sky_horizon_color = Color(0.12, 0.23, 0.41) if web_preview else Color(0.065, 0.145, 0.285)
			proc_sky.sky_curve = 0.22
			proc_sky.ground_bottom_color = Color(0.010, 0.016, 0.032)
			proc_sky.ground_horizon_color = Color(0.045, 0.088, 0.165)
			proc_sky.sun_angle_max = 12.0
			proc_sky.sun_curve = 0.18
		sky.sky_material = proc_sky
	sky.process_mode = Sky.PROCESS_MODE_REALTIME if forward_plus else Sky.PROCESS_MODE_QUALITY

	var env := Environment.new()
	env.background_mode = Environment.BG_SKY
	env.sky = sky
	env.background_energy_multiplier = 1.05 if preset == PRESET_NIGHT_NEON else 1.12
	env.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	env.ambient_light_sky_contribution = 0.85
	env.ambient_light_energy = 0.54 if preset == PRESET_NIGHT_NEON else 0.72
	env.reflected_light_source = Environment.REFLECTION_SOURCE_SKY
	# Preserve road edges and the car silhouette in the Web preview's simpler lighting path.
	if web_preview and preset == PRESET_NIGHT_NEON:
		env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
		env.ambient_light_color = Color(0.40, 0.49, 0.66)
		env.ambient_light_energy = 0.85

	# ACES Filmic Tonemapping (safe on both Forward+ and GL Compatibility)
	env.tonemap_mode = Environment.TONE_MAPPER_ACES
	env.tonemap_exposure = exposure_scale
	env.tonemap_white = 6.0 if preset == PRESET_NIGHT_NEON else 5.2

	# Selective HDR Glow / Bloom
	env.glow_enabled = true
	env.glow_normalized = false
	env.glow_intensity = bloom_scale
	env.glow_strength = 0.92 if preset == PRESET_NIGHT_NEON else 0.82
	env.glow_bloom = 0.30 if preset == PRESET_NIGHT_NEON else 0.22
	env.glow_hdr_threshold = 0.94 if preset == PRESET_NIGHT_NEON else 1.05
	env.glow_hdr_scale = 2.0
	env.glow_blend_mode = Environment.GLOW_BLEND_MODE_SOFTLIGHT
	env.set_glow_level(0, 0.55)
	env.set_glow_level(1, 1.0)
	env.set_glow_level(2, 0.80)
	env.set_glow_level(3, 0.42)
	env.set_glow_level(4, 0.18)
	env.set_glow_level(5, 0.06)

	# Subtle cinema color grade
	env.adjustment_enabled = true
	env.adjustment_contrast = 1.05 if preset == PRESET_NIGHT_NEON else 1.04
	env.adjustment_saturation = 1.10 if preset == PRESET_NIGHT_NEON else 1.12

	# Native Forward+ High-Craft Passes (automatically disabled on Web GL Compatibility)
	if forward_plus:
		env.ssr_enabled = true
		env.ssr_max_steps = 80
		env.ssr_fade_in = 0.12
		env.ssr_fade_out = 1.8
		env.ssr_depth_tolerance = 0.25

		env.ssao_enabled = true
		env.ssao_radius = 1.15
		env.ssao_intensity = 1.65
		env.ssao_power = 1.5
		env.ssao_detail = 0.6

		env.ssil_enabled = enable_ssil
		if enable_ssil:
			env.ssil_radius = 5.0
			env.ssil_intensity = 1.15
			env.ssil_sharpness = 0.9

		env.sdfgi_enabled = enable_sdfgi
		if enable_sdfgi:
			env.sdfgi_use_occlusion = true
			env.sdfgi_bounce_feedback = 0.60
			env.sdfgi_cascades = 4
			env.sdfgi_min_cell_size = 0.45
			env.sdfgi_energy = 1.05
			env.sdfgi_normal_bias = 1.1
			env.sdfgi_probe_bias = 1.1

		env.volumetric_fog_enabled = enable_volumetric_fog
		if enable_volumetric_fog:
			if preset == PRESET_GOLDEN_COAST:
				env.volumetric_fog_density = 0.011
				env.volumetric_fog_albedo = Color(0.95, 0.78, 0.58)
				env.volumetric_fog_emission = Color(0.18, 0.10, 0.05)
				env.volumetric_fog_emission_energy = 0.32
				env.volumetric_fog_anisotropy = 0.68
			else:
				env.volumetric_fog_density = 0.024
				env.volumetric_fog_albedo = Color(0.16, 0.24, 0.40)
				env.volumetric_fog_emission = Color(0.012, 0.024, 0.056)
				env.volumetric_fog_emission_energy = 0.64
				env.volumetric_fog_anisotropy = 0.78
			env.volumetric_fog_length = 140.0
			env.volumetric_fog_detail_spread = 1.45
			env.volumetric_fog_gi_inject = 1.15
			env.volumetric_fog_temporal_reprojection_enabled = true
	else:
		env.ssr_enabled = false
		env.ssao_enabled = false
		env.ssil_enabled = false
		env.sdfgi_enabled = false
		env.volumetric_fog_enabled = false

	return env

static func apply_preset(
	world_env: WorldEnvironment,
	dir_light: DirectionalLight3D,
	preset_name: String = PRESET_NIGHT_NEON,
	opts: Dictionary = {}
) -> Dictionary:
	var preset := normalize_preset(preset_name)
	var env := build_environment(preset, opts)
	if world_env != null:
		world_env.environment = env
	if dir_light != null:
		dir_light.shadow_enabled = true
		dir_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
		dir_light.directional_shadow_max_distance = 160.0
		if preset == PRESET_GOLDEN_COAST:
			dir_light.light_color = Color(1.0, 0.84, 0.62)
			dir_light.light_energy = 1.85
			dir_light.light_volumetric_fog_energy = 0.75
			dir_light.rotation_degrees = Vector3(-19.0, 42.0, 0.0)
		else:
			dir_light.light_color = Color(0.58, 0.76, 1.0)
			dir_light.light_energy = 0.65
			dir_light.light_volumetric_fog_energy = 0.38
			dir_light.rotation_degrees = Vector3(-40.0, -32.0, 0.0)
	return {
		"preset": preset,
		"forwardPlusActive": is_forward_plus_active(),
		"environment": env,
	}
