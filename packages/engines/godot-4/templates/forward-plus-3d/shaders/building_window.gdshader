shader_type spatial;
render_mode blend_mix, depth_draw_opaque, cull_back, diffuse_burley, specular_schlick_ggx;

uniform vec3 glow_color : source_color = vec3(0.95, 0.62, 0.24);
uniform vec3 alt_color : source_color = vec3(0.32, 0.72, 1.0);
uniform float emission_strength = 1.05;
uniform float room_density = 0.52;

varying vec3 world_pos;
varying vec3 world_nrm;

float hash21(vec2 p) {
	p = fract(p * vec2(127.31, 311.73));
	p += dot(p, p + 41.27);
	return fract(p.x * p.y);
}

void vertex() {
	world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	world_nrm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}

void fragment() {
	// Project architectural room grid along horizontal facade coordinate + world height Y
	float horiz = abs(world_nrm.x) > 0.5 ? world_pos.z : world_pos.x;
	vec2 cell_uv = vec2(horiz * 0.42, world_pos.y * 0.28);
	vec2 cell_id = floor(cell_uv);
	vec2 f = fract(cell_uv);

	// Structural window mullions + horizontal floor slab dividers
	float mullion_x = smoothstep(0.03, 0.07, f.x) * (1.0 - smoothstep(0.93, 0.97, f.x));
	float mullion_y = smoothstep(0.08, 0.14, f.y) * (1.0 - smoothstep(0.86, 0.92, f.y));
	float pane = mullion_x * mullion_y;

	// Realistic room occupancy: mix of dark unlit offices, dim warm interiors, and crisp lit rooms
	float rnd = hash21(cell_id + floor(world_pos.xz * 0.04));
	float rnd2 = hash21(cell_id * 1.9 + vec2(13.7, 7.3));
	float is_lit = smoothstep(1.0 - room_density, 1.0 - room_density + 0.14, rnd);

	// Subtle interior ceiling-to-floor light gradient & venetian blind micro-stripes
	float blinds = 0.84 + 0.16 * sin(f.y * 42.0);
	float ceiling_grad = mix(0.45, 1.15, smoothstep(0.15, 0.85, f.y));
	// Ground-floor storefronts (Y < 5.5m) stay tastefully dim & moody so they never overpower the hero
	float ground_atten = mix(0.38, 1.0, smoothstep(2.5, 8.5, world_pos.y));

	vec3 room_tint = mix(glow_color, alt_color, step(0.76, rnd2) * 0.65);
	float lum = pane * is_lit * (0.35 + 0.65 * rnd2) * blinds * ceiling_grad * ground_atten;

	float hi_fac = smoothstep(4.5, 13.0, world_pos.y);
	ALBEDO = mix(vec3(0.018, 0.026, 0.044), room_tint * 0.20, pane * is_lit);
	ROUGHNESS = mix(0.32, mix(0.26, 0.10, hi_fac), pane);
	METALLIC = mix(0.35, 0.16, pane);
	CLEARCOAT = mix(0.14, 0.52, hi_fac);
	CLEARCOAT_ROUGHNESS = mix(0.22, 0.08, hi_fac);
	EMISSION = room_tint * lum * emission_strength;
}
