// The whole pill is this one pixel shader. `bg` is the live desktop under the
// window, `ui` the words and icons as a white mask, `cov` the cover.
cbuffer C : register(b0) {
    float4 size;   // window w, h, dpi scale, animated time
    float4 cap;    // window origin in bg, bg size
    float4 valid;  // the part of bg that is on the screen
    float4 look;   // new cover over the old 0..1, play, loudness, cover there
    float4 hot;    // hover: prev, play, next, seek
    float4 seek;   // position 0..1, pointer x, y, pointer inside
    float4 form;   // drop 0..1, stretched into a pill 0..1, cover hovered, colour wave 0..1
    float4 a0, b0_, a1, b1;   // the last cover's two colours, and this one's
    float4 beat;       // bass, middle, treble, the last beat dying away
    float4 ring;       // two waves from the cover: how far, how strong
    float4 drop[12];   // x, y, radius, which colour
    float4 pull[12];   // which way it flies, and how far that stretches it
    float4 style;      // style id, edge refraction, frost radius, tint strength
};
Texture2D bg : register(t0);
Texture2D ui : register(t1);
Texture2D cov : register(t2);
Texture2D old : register(t3);
SamplerState ls : register(s0);

struct V { float4 pos : SV_Position; };
V vs(uint i : SV_VertexID) { V o; o.pos = float4(i == 1 ? 3 : -1, i == 2 ? -3 : 1, 0, 1); return o; }

static const float PI2 = 6.2831853;

float3 desk(float2 p, float lod) {
    float2 q = clamp(p + cap.xy, valid.xy + 1, valid.zw - 1);
    return bg.SampleLevel(ls, q / cap.zw, lod).rgb;
}
// A small round blur. At no radius it is the sharp picture.
float3 frost(float2 p, float r) {
    float lod = max(log2(max(r, 0.01) * 0.55), 0);
    float3 s = desk(p, lod) * 1.4;
    float w = 1.4;
    [unroll] for (int i = 0; i < 10; i++) {
        float a = i * 2.39996, k = sqrt((i + 0.5) / 10.0);
        s += desk(p + r * k * float2(cos(a), sin(a)), lod);
        w += 1;
    }
    return s / w;
}
// 0 on a dark ground, 1 on a bright one.
float dusk(float2 p) {
    float l = 0;
    [unroll] for (int i = -1; i <= 1; i++) l += dot(desk(p + float2(i * 14.0, 0), 4.6), float3(0.2126, 0.7152, 0.0722));
    return smoothstep(0.56, 0.64, l / 3);
}
// What shows at `at` when the glass there leans light by `o`: each colour by its own.
float3 seen_(float2 at, float2 o, float r) {
    return float3(frost(at + o * 0.90, r).r, frost(at + o, r).g, frost(at + o * 1.11, r).b);
}
float box(float2 p, float2 half_, float r, out float2 n) {
    float2 q = abs(p) - half_ + r, m = max(q, 0);
    float l = length(m);
    n = l > 1e-4 ? sign(p) * m / l : (q.x > q.y ? float2(sign(p.x), 0) : float2(0, sign(p.y)));
    return l + min(max(q.x, q.y), 0) - r;
}
float3 film(float x) { return 0.5 + 0.5 * cos(PI2 * (x + float3(0.0, 0.33, 0.62))); }
float lens(float t) { return 1 - sqrt(saturate(1 - t * t)); }

float4 ps(V v) : SV_Target {
    float S = size.z, T = size.w, pop = form.x, open = form.y;
    int sty = int(style.x + 0.5);
    float2 p = v.pos.xy / S;                       // in the pill's own units
    float2 home = float2(56, 54);                  // the cover's middle, where the drop lands
    float2 c = p - float2(250, 54);

    // a drop round the cover that stretches to the right
    float R = max(46 * pop, 0.01), reach = 194 * open;
    float2 mid = home + float2(reach, 0), n, nsh;
    float d = box(p - mid, float2(R + reach, R), R, n);
    float ds = box(p - mid - float2(0, 5), float2(R + reach, R), R, nsh);
    float shadow = 0.24 * saturate(pop) * exp(-max(ds + 4, 0) * max(ds + 4, 0) / 60.0);
    float inside = saturate(0.5 - d * S);
    if (inside <= 0) return float4(0, 0, 0, shadow);
    float body = smoothstep(0.62, 1.0, open);      // words and buttons come when there is room

    float2 light = normalize(lerp(float2(-0.47, -0.88), (seek.yz - float2(250, 54)) / float2(240, 60) + float2(0.001, -0.35), seek.w * 0.75));

    // How bright it is behind: here, and behind the word or button this pixel is
    // part of. Each takes white or dark ink by its own ground.
    float bright = dusk(p * S);
    float2 seat = float2(p.x < 320 ? p.x : p.x < 361 ? 338 : p.x < 408 ? 384 : p.x < 449 ? 430 : 467, p.x < 320 ? 50 : 54);
    float inkDark = dusk(seat * S);

    // the cover's colours. A new cover's spread out from it as a wave.
    float far = length((p - home) * float2(1, 1.25));
    float front = (form.w * 620 - far) / 110, k1 = smoothstep(0, 1, front);
    float3 A = lerp(a0.rgb, a1.rgb, k1), Bc = lerp(b0_.rgb, b1.rgb, k1);
    if (sty == 0) A = Bc = float3(1, 1, 1); // Glass stays clear regardless of the song
    float crest = 4 * k1 * (1 - k1) * (1 - form.w);
    float side = smoothstep(0.12, 0.92, p.x / 500 + 0.10 * sin(p.y * 0.035 + T * 0.35) + 0.07 * sin(T * 0.23));
    float3 tint = lerp(A, Bc, side);
    tint = saturate(1.0 - (1.0 - tint) * style.w);

    // how the pill's edge bends light
    float t = saturate(1 + d / 27.0);
    float2 off = -n * lens(t) * 58.0 * min(pop, 1) * style.y;

    // a beat runs through the glass as a ripple
    float2 out_ = (p - home) / max(length(p - home), 1);
    float go = length(p - home), wave_ = 0;
    [unroll] for (int w = 0; w < 2; w++) {
        float2 rg = w ? ring.zw : ring.xy;
        float x = (go - rg.x) / 20;
        wave_ += rg.y * exp(-x * x);
        off += out_ * rg.y * x * exp(-x * x) * 26;
    }

    // words need a calmer ground: blur only there
    float words = smoothstep(86, 112, p.x) * (1 - smoothstep(282, 326, p.x)) * (1 - smoothstep(24, 46, abs(c.y))) * body;
    float r = 0.3 + 2.6 * words + 2.0 * t * t * t + crest * 2.5 + style.z;
    float2 at = v.pos.xy;
    float3 col = seen_(at, off * S, r * S);
    col = col * 0.95 + 0.065 * (1 - bright);

    // Coloured glass: the more of it light goes through, the more colour it
    // takes. Clear in the middle, rich at the edge, by the cover.
    float3 dt_ = tint;
    float near = exp(-far * far / 5200.0);
    float thick = (sty == 4 ? 0.12 : sty == 1 ? 0.42 : 0.34) + 1.25 * t * t + 0.55 * near + 0.22 * beat.w + 0.10 * beat.x;
    float3 through = exp(-thick * (1.0 - dt_) * 1.15);
    float lit = ((sty == 4 ? 0.20 : 0.13) + 0.26 * t * t + 0.22 * near + 0.12 * beat.w + 0.06 * beat.x) * lerp(1, 0.45, bright);
    col = col * through + dt_ * lit * (1 - 0.35 * col);
    col += (A * 0.6 + 0.4) * crest * 0.30 + (tint * 0.7 + 0.3) * wave_ * 0.15;

    float L = dot(n, light);
    float3 shine = lerp(1, tint, 0.28);
    // the pill's rim
    float hair = saturate(1 - abs(d + 0.8) / 1.1);
    col = lerp(col, lerp(film(atan2(n.y, n.x) / PI2 + c.x / 420 + T * 0.02), tint, 0.5), 0.14 * t * t * t * t);
    col += shine * (hair * (0.22 + 0.62 * L * L + 0.22 * beat.w) + t * t * t * (0.05 + 0.20 * saturate(L) * saturate(L)) + 0.05 * saturate(1 - (c.y + 46) / 34));

    // style finish
    if (sty == 1) col = lerp(col, lerp(tint, float3(0.86, 0.89, 0.94), 0.55), 0.20);
    else if (sty == 2) col += (tint * 0.6 + 0.05) * (0.20 * near + 0.35 * t * t + 0.04);
    else if (sty == 3) col = lerp(col, float3(0.035, 0.04, 0.055) + tint * 0.10, 0.84);

    // on a bright ground light does not show, so the edges are drawn by shade
    float sh = 0.12 * t * t * t * (1 - 0.6 * saturate(L)) + 0.24 * saturate(1 - abs(d + 0.6) / 1.0);
    col = min(col, lerp(2.0, 1.0, bright)) * (1 - bright * saturate(sh));

    float3 ink = lerp(float3(1, 1, 1), float3(0.05, 0.06, 0.09), inkDark);
    if (sty == 3) ink = float3(1, 1, 1);
    float3 anti = 1 - ink;

    // round plates under the buttons
    static const float4 K[3] = { float4(338, 54, 17, 0), float4(384, 54, 24, 0.13), float4(430, 54, 17, 0) };
    float hs[3] = { hot.x, hot.y, hot.z };
    [unroll] for (int k = 0; k < 3; k++) {
        float2 e = p - K[k].xy;
        float l = length(e), kd = l - K[k].z * (1 + 0.04 * hs[k]), on = saturate(0.5 - kd * S) * body;
        float a = K[k].w + 0.16 * hs[k], KL = dot(e / max(l, 1e-3), light);
        col = lerp(col, lerp(lerp(1, tint, 0.2), ink, 0.35 * inkDark), on * a);
        col += saturate(1 - abs(kd + 0.8) / 1.0) * saturate(a * 12) * (0.14 + 0.45 * KL * KL) * body;
    }

    // the cover, rounded per pixel
    float cs = max(pop, 0.01) * (1 + 0.03 * form.z + 0.035 * beat.w);
    float2 an;
    float ad = box(p - home, float2(31, 31) * cs, 16 * cs, an), ain = saturate(0.5 - ad * S);
    col *= 1 - 0.26 * exp(-max(ad, 0) * max(ad, 0) / 22.0) * (1 - ain);
    float2 at_ = (p - home) / (62 * cs) + 0.5;
    float3 art = lerp(lerp(col, 1, 0.16), lerp(old.Sample(ls, at_).rgb, cov.Sample(ls, at_).rgb, look.x), look.w);
    art = lerp(art, art * 0.45, form.z);
    float AL = dot(an, light);
    art += saturate(1 - abs(ad + 0.7) / 0.9) * (0.10 + 0.42 * AL * AL);
    col = lerp(col, art, ain);

    // the song's line
    float2 ln, sp = p - float2(197, 74);
    float th = 2.0 + 0.9 * hot.w;
    float sd = box(sp, float2(95, th), th, ln), sx = 102 + 190 * seek.x;
    float on = saturate(0.5 - sd * S) * body;
    col = lerp(col, anti, 0.20 * saturate(1 - sd / 3.0) * body);
    col = lerp(col, p.x < sx ? lerp(ink, tint, 0.30 * (1 - inkDark)) : ink, on * (p.x < sx ? 0.96 : 0.32));
    float kn = length(p - float2(sx, 74)) - (3.2 + 2.6 * hot.w);
    col = lerp(col, ink, saturate(0.5 - kn * S) * body);

    // words and icons, each with a soft shade of the other colour
    float2 uv = v.pos.xy / size.xy;
    float seen = p.x < 92 ? form.z : body;
    float halo = ui.SampleLevel(ls, uv, 1.8).a * 0.75 + ui.SampleLevel(ls, uv, 3.2).a * 0.80;
    col = lerp(col, anti, saturate(halo) * 0.50 * seen * (p.x >= 92));
    col = lerp(col, p.x < 92 ? 1 : ink, ui.SampleLevel(ls, uv, 0).a * seen);

    col = saturate(col);
    return float4(col * inside, inside + shadow * (1 - inside));
}
