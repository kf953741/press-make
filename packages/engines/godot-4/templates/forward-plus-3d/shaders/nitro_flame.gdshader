shader_type spatial;
render_mode blend_add, depth_draw_never, cull_disabled, unshaded;

uniform vec3 outer_color : source_color = vec3(0.02, 0.24, 1.0);
uniform vec3 core_color : source_color = vec3(0.74, 0.94, 1.0);
uniform float intensity = 1.0;
uniform float hdr_multiplier = 3.2;
uniform float sim_time = 0.0;

float hash(vec2 p) {
	return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	f = f * f * (3.0 - 2.0 * f);
	return mix(
		mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
		mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
		f.y
	);
}

void vertex() {
	float flicker = sin(sim_time * 54.0 + UV.y * 22.0 + UV.x * 6.28) * 0.055 * UV.y;
	VERTEX.xz *= 1.0 + flicker;
}

void fragment() {
	float t = UV.y;
	float n1 = noise(vec2(UV.x * 5.0, t * 7.5 - sim_time * 28.0));
	float n2 = noise(vec2(UV.x * 11.0 + 3.1, t * 14.0 - sim_time * 44.0));
	float turb = n1 * 0.62 + n2 * 0.38;

	// Distinct high-contrast supersonic Mach shock diamonds pulsing inside deep cobalt plasma
	float diamonds = pow(max(0.0, cos(t * 30.0 - sim_time * 16.0)), 10.0) * (1.0 - t * 0.62);
	float fresnel = pow(abs(dot(normalize(NORMAL), normalize(VIEW))), 0.95);

	float length_fade = smoothstep(0.0, 0.05, t) * pow(max(0.0, 1.0 - t), 1.55);
	float core_mask = (1.0 - smoothstep(0.02, 0.32, t)) * fresnel * 0.72 + diamonds * 0.92;

	vec3 col = mix(outer_color, core_color, clamp(core_mask, 0.0, 1.0));
	col += vec3(0.75, 0.95, 1.0) * diamonds * 0.95;
	float alpha = length_fade * fresnel * (0.48 + 0.52 * turb) * intensity;

	ALBEDO = col * hdr_multiplier * intensity;
	ALPHA = clamp(alpha, 0.0, 1.0);
}
