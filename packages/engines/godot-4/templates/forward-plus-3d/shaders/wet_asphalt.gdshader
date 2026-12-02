shader_type spatial;
render_mode blend_mix, depth_draw_opaque, cull_back, diffuse_burley, specular_schlick_ggx;

// Optional PBR textures (leave use_pbr_textures = false for pure lightweight procedural tarmac)
uniform bool use_pbr_textures = false;
uniform sampler2D albedo_tex : source_color, hint_default_black, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D normal_tex : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D rough_tex : hint_roughness_r, filter_linear_mipmap_anisotropic, repeat_enable;

// Optional Planar Mirror SubViewport reflection blended smoothly with Forward+ SSR
uniform bool use_planar_reflection = false;
uniform sampler2D planar_refl_tex : source_color, hint_default_black, filter_linear_mipmap;
uniform float planar_refl_strength = 0.78;

uniform float road_half_width = 10.5;
uniform float tile_scale = 0.24;
uniform float wetness = 0.92;
uniform float puddle_coverage = 0.62;
uniform float sim_time = 0.0;

// Dynamic hero vehicle contact AO, perimeter underglow, brake & nitro floor bounce
uniform vec3 car_pos = vec3(0.0, 0.0, 0.0);
uniform vec3 car_forward = vec3(0.0, 0.0, -1.0);
uniform float underglow_strength = 0.68;
uniform vec3 underglow_color : source_color = vec3(0.05, 0.74, 1.0);
uniform float brake_glow_strength = 0.42;
uniform float nitro_glow_strength = 0.0;

varying vec3 world_pos;

float square(float x) { return x * x; }

float hash21(vec2 p) {
	p = fract(p * vec2(234.34, 435.345));
	p += dot(p, p + 34.23);
	return fract(p.x * p.y);
}

float vnoise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i);
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
	float v = 0.0;
	float a = 0.5;
	mat2 rot = mat2(vec2(0.8, 0.6), vec2(-0.6, 0.8));
	for (int i = 0; i < 4; i++) {
		v += a * vnoise(p);
		p = rot * p * 2.05 + vec2(17.1, 31.7);
		a *= 0.5;
	}
	return v;
}

vec2 compute_rain_ripples(vec2 wp, float t) {
	vec2 total = vec2(0.0);
	for (int layer = 0; layer < 2; layer++) {
		float sc = (layer == 0) ? 1.55 : 2.55;
		vec2 uv = wp * sc + vec2(float(layer) * 19.3, float(layer) * 7.1);
		vec2 cell = floor(uv);
		vec2 f = fract(uv) - 0.5;
		float rnd = hash21(cell + float(layer) * 53.7);
		float phase = fract(t * (1.05 + 0.45 * rnd) + rnd * 6.2831);
		vec2 center = vec2(hash21(cell + 11.1) - 0.5, hash21(cell + 29.7) - 0.5) * 0.45;
		vec2 d = f - center;
		float dist = length(d);
		float radius = phase * 0.48;
		float ring = exp(-square((dist - radius) * 24.0)) * sin((dist - radius) * 48.0);
		float fade = (1.0 - phase) * (1.0 - phase) * smoothstep(0.01, 0.06, phase);
		vec2 dir = dist > 0.001 ? d / dist : vec2(0.0);
		total += dir * ring * fade * 0.28;
	}
	return total;
}

void vertex() {
	world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

void fragment() {
	vec2 wp = world_pos.xz;
	vec2 uv = wp * tile_scale;
	vec2 uv_detail = wp * (tile_scale * 2.9);

	// Sample PBR asphalt maps when supplied, or synthesize fine stone aggregate procedurally
	vec3 asphalt_col;
	vec3 asphalt_n;
	float raw_rough;
	float micro_grain = vnoise(wp * 14.0) * 0.55 + vnoise(wp * 34.0) * 0.45;

	if (use_pbr_textures) {
		vec3 base_diff = texture(albedo_tex, uv).rgb;
		vec3 micro_diff = texture(albedo_tex, uv_detail).rgb;
		asphalt_col = mix(base_diff, base_diff * (0.76 + 0.48 * micro_diff), 0.42);
		vec3 n_main = texture(normal_tex, uv).rgb * 2.0 - 1.0;
		vec3 n_micro = texture(normal_tex, uv_detail).rgb * 2.0 - 1.0;
		asphalt_n = normalize(vec3(n_main.xy + n_micro.xy * 0.35, max(0.2, n_main.z)));
		raw_rough = texture(rough_tex, uv).r;
	} else {
		float coarse = fbm(wp * 0.85);
		float stone = mix(0.20, 0.38, coarse * 0.55 + micro_grain * 0.45);
		asphalt_col = vec3(stone * 0.94, stone * 0.98, stone * 1.08);
		float eps = 0.045;
		float gx = vnoise((wp + vec2(eps, 0.0)) * 18.0) - vnoise((wp - vec2(eps, 0.0)) * 18.0);
		float gz = vnoise((wp + vec2(0.0, eps)) * 18.0) - vnoise((wp - vec2(0.0, eps)) * 18.0);
		asphalt_n = normalize(vec3(gx * 0.55, gz * 0.55, 1.0));
		raw_rough = clamp(0.45 + (micro_grain - 0.5) * 0.38 + (coarse - 0.5) * 0.22, 0.22, 0.86);
	}

	// Macro road wear & wheel ruts along 4 lanes
	float ax = abs(wp.x);
	float rut_inner = exp(-square((ax - 2.75) * 0.68));
	float rut_outer = exp(-square((ax - 7.35) * 0.68));
	float gutter = smoothstep(road_half_width - 2.1, road_half_width - 0.1, ax);
	float rut_mask = clamp(rut_inner * 0.78 + rut_outer * 0.70 + gutter * 0.85, 0.0, 1.0);

	// Smoothly feathered multi-octave puddle mask (zero sharp oily cutout blobs)
	float macro_n = fbm(vec2(wp.x * 0.14, wp.y * 0.055));
	float mid_n = fbm(vec2(wp.x * 0.38, wp.y * 0.15) + vec2(4.2, -9.1));
	float micro_n = vnoise(wp * 0.95);
	float puddle_field = macro_n * 0.58 + mid_n * 0.28 + micro_n * 0.14 + rut_mask * 0.18 - (1.0 - puddle_coverage) * 0.46;
	float puddle = smoothstep(0.32, 0.74, puddle_field) * wetness;
	float damp_film = smoothstep(0.18, 0.56, puddle_field) * wetness;

	// Wet asphalt porosity darkening
	float wear_dark = 1.0 - rut_mask * 0.16;
	vec3 wet_col = asphalt_col * mix(vec3(0.75, 0.77, 0.82), vec3(0.30, 0.33, 0.40), wetness) * wear_dark;
	wet_col = mix(wet_col, wet_col * 0.64, puddle);

	// Highway lane markings
	float paint_wear = smoothstep(0.18, 0.72, raw_rough + (micro_grain - 0.5) * 0.32);
	float paint_alpha = 0.0;
	vec3 paint_col = vec3(0.85);

	float center_a = 1.0 - smoothstep(0.055, 0.085, abs(ax - 0.19));
	float dash_cycle = fract(wp.y * 0.115);
	float dash_mask = step(0.42, dash_cycle);
	float lane_div = (1.0 - smoothstep(0.055, 0.085, abs(ax - 5.0))) * dash_mask;
	float edge_line = 1.0 - smoothstep(0.075, 0.11, abs(ax - (road_half_width - 0.85)));

	if (center_a > 0.01) {
		paint_col = vec3(0.95, 0.64, 0.12);
		paint_alpha = max(paint_alpha, center_a * 0.86);
	}
	float white_lines = max(lane_div * 0.80, edge_line * 0.86);
	if (white_lines > paint_alpha) {
		paint_col = vec3(0.86, 0.90, 0.96);
		paint_alpha = white_lines;
	}
	paint_alpha *= mix(0.66, 1.0, paint_wear) * (1.0 - puddle * 0.36);
	vec3 final_albedo = mix(wet_col, paint_col * 0.68, paint_alpha);

	// Roughness transition: gritty damp tarmac -> silky wet sheen -> mirror puddles
	float dry_rough = clamp(mix(0.58, 0.84, raw_rough), 0.48, 0.88);
	float damp_rough = clamp(mix(0.22, 0.44, raw_rough) - rut_mask * 0.06 - damp_film * 0.08, 0.14, 0.46);
	float base_rough = mix(dry_rough, damp_rough, wetness);
	base_rough = mix(base_rough, base_rough * 0.84, paint_alpha);
	float final_rough = mix(base_rough, 0.025, puddle);
	float final_metallic = mix(0.04 + rut_mask * 0.04 * wetness, 0.24, puddle);

	// Normals: gritty asphalt outside puddles, smooth water + concentric rain ripples inside puddles
	vec2 ripples = compute_rain_ripples(wp, sim_time) * smoothstep(0.15, 0.65, puddle);
	vec3 water_n = normalize(vec3(asphalt_n.xy * 0.10 + ripples, 1.0));
	vec3 blended_n = normalize(mix(asphalt_n, water_n, puddle));

	// Physical chassis & 4-tire contact AO
	vec2 car_rel = wp - car_pos.xz;
	vec2 fwd2 = normalize(car_forward.xz + vec2(0.0001, 0.0));
	vec2 right2 = vec2(-fwd2.y, fwd2.x);
	float local_fwd = dot(car_rel, fwd2);
	float local_right = dot(car_rel, right2);

	float body_box_d = length(vec2(max(0.0, abs(local_right) - 0.62) / 0.54, max(0.0, abs(local_fwd) - 1.65) / 0.72));
	float body_ao = 1.0 - exp(-body_box_d * body_box_d * 3.2) * 0.90;
	float t_fl = exp(-dot(vec2((local_right + 0.84) / 0.34, (local_fwd - 1.15) / 0.48), vec2((local_right + 0.84) / 0.34, (local_fwd - 1.15) / 0.48)) * 2.8);
	float t_fr = exp(-dot(vec2((local_right - 0.84) / 0.34, (local_fwd - 1.15) / 0.48), vec2((local_right - 0.84) / 0.34, (local_fwd - 1.15) / 0.48)) * 2.8);
	float t_rl = exp(-dot(vec2((local_right + 0.82) / 0.36, (local_fwd + 1.50) / 0.50), vec2((local_right + 0.82) / 0.36, (local_fwd + 1.50) / 0.50)) * 2.8);
	float t_rr = exp(-dot(vec2((local_right - 0.82) / 0.36, (local_fwd + 1.50) / 0.50), vec2((local_right - 0.82) / 0.36, (local_fwd + 1.50) / 0.50)) * 2.8);
	float tire_ao = 1.0 - clamp(t_fl + t_fr + t_rl + t_rr, 0.0, 1.0) * 0.94;
	float contact_ao = min(body_ao, tire_ao);

	// Optional Planar Mirror SubViewport reflection blended with Forward+ SSR
	vec3 planar_emission = vec3(0.0);
	if (use_planar_reflection) {
		vec2 refl_uv = vec2(SCREEN_UV.x, 1.0 - SCREEN_UV.y);
		float distort_scale = mix(0.022, 0.0055, puddle);
		vec2 uv_distort = (asphalt_n.xy * distort_scale) + (ripples * 0.032);
		float v_spread = mix(0.032, 0.0045, puddle);
		vec3 r0 = texture(planar_refl_tex, clamp(refl_uv + uv_distort, vec2(0.002), vec2(0.998))).rgb;
		vec3 r1 = texture(planar_refl_tex, clamp(refl_uv + uv_distort + vec2(0.0, v_spread), vec2(0.002), vec2(0.998))).rgb;
		vec3 r2 = texture(planar_refl_tex, clamp(refl_uv + uv_distort - vec2(0.0, v_spread), vec2(0.002), vec2(0.998))).rgb;
		vec3 r3 = texture(planar_refl_tex, clamp(refl_uv + uv_distort + vec2(0.0, v_spread * 2.2), vec2(0.002), vec2(0.998))).rgb;
		vec3 r4 = texture(planar_refl_tex, clamp(refl_uv + uv_distort - vec2(0.0, v_spread * 2.2), vec2(0.002), vec2(0.998))).rgb;
		vec3 planar_col = r0 * 0.34 + (r1 + r2) * 0.22 + (r3 + r4) * 0.11;
		float ndv = clamp(dot(normalize(NORMAL), normalize(VIEW)), 0.0, 1.0);
		float fresnel = 0.14 + 0.86 * pow(max(1.0 - ndv, 0.0), 3.6);
		float refl_weight = mix(0.24, 0.86, puddle) * fresnel * planar_refl_strength * wetness * mix(0.15, 1.0, contact_ao) * (1.0 - paint_alpha * 0.45);
		planar_emission = planar_col * refl_weight;
	}

	// Dynamic car perimeter underglow, crimson brake bounce & cobalt nitro reflection
	float under_d = length(vec2(local_right / 1.40, local_fwd / 2.48));
	float under_ring = exp(-square(under_d - 0.88) * 4.5) * underglow_strength * tire_ao;
	float rear_d = length(vec2(local_right / 2.1, (local_fwd + 3.2) / 3.4));
	float rear_mask = exp(-rear_d * rear_d * 1.5) * brake_glow_strength;
	float nitro_d = length(vec2(local_right / 1.55, (local_fwd + 3.9) / 3.6));
	float nitro_mask = exp(-nitro_d * nitro_d * 1.4) * nitro_glow_strength;

	float bounce_boost = mix(0.50, 1.30, puddle);
	vec3 car_bounce = (
		underglow_color * under_ring * 0.20 +
		vec3(1.0, 0.05, 0.08) * rear_mask * 0.32 +
		vec3(0.04, 0.34, 1.0) * nitro_mask * 0.65
	) * bounce_boost;

	ALBEDO = final_albedo * contact_ao;
	ROUGHNESS = final_rough;
	METALLIC = final_metallic * mix(0.30, 1.0, contact_ao);
	SPECULAR = mix(0.56, 0.90, puddle) * mix(0.20, 1.0, contact_ao);
	NORMAL_MAP = blended_n * 0.5 + 0.5;
	NORMAL_MAP_DEPTH = mix(0.95, 0.38, puddle);
	EMISSION = planar_emission + car_bounce;
}
