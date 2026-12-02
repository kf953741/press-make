shader_type spatial;
render_mode blend_add, depth_draw_never, cull_disabled, unshaded;

uniform vec3 beam_color : source_color = vec3(0.76, 0.90, 1.0);
uniform float intensity = 0.18;
uniform float sim_time = 0.0;

void fragment() {
	// UV.y = 0 at headlight lens -> 1 at far end of cone
	float t = UV.y;
	float ndv = abs(dot(normalize(NORMAL), normalize(VIEW)));
	// Soft Fresnel edge fade so cone never looks like hard milky geometry
	float edge_soft = pow(max(ndv, 0.0), 2.35);
	float length_fade = smoothstep(0.0, 0.10, t) * pow(max(0.0, 1.0 - t), 1.85);
	// Subtle drifting rain-mist turbulence inside shaft
	float mist = 0.86 + 0.14 * sin(t * 24.0 - sim_time * 4.0 + UV.x * 12.56);
	float alpha = edge_soft * length_fade * mist * intensity;
	ALBEDO = beam_color * (1.15 + 0.45 * (1.0 - t));
	ALPHA = clamp(alpha, 0.0, 0.42);
}
