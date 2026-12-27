// Clean-room GLSL ES 3.00 reimplementation of the Dual-State Orb look:
// layered volumetric bands, Display-P3 AgX tonemap, Jimenez-style soft bloom,
// red-amber optical halation, and premultiplied light-over-surface finalize.
// Visual math and color constants credited in THIRD_PARTY_NOTICES.md.

export const ORB_VERTEX_SHADER = `#version 300 es
precision highp float;

out vec2 vUv;

void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const ORB_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uSpin;
uniform float uBracket;
uniform float uThink;
uniform float uDormant;
uniform float uSpawn;
uniform float uHover;
uniform float uPress;
uniform float uShockwave;
uniform float uSuccess;
uniform float uTilt;
uniform float uEdge;
uniform vec2 uCursor;
uniform vec2 uCursorVel;
uniform float uLight;
uniform float uRingKind;

const float PI = 3.14159265359;
const float TAU = 6.28318530718;
const float ORB_R = 0.60;

const vec3 kLumaRec2020 = vec3(0.26270021, 0.67799807, 0.05930172);
const vec3 kLumaP3 = vec3(0.22897456, 0.69173852, 0.07928691);

const mat3 kSrgbToP3 = mat3(
  vec3(0.8225, 0.0332, 0.0171),
  vec3(0.1774, 0.9669, 0.0724),
  vec3(0.0000, 0.0000, 0.9108)
);

const mat3 kP3ToSrgb = mat3(
  vec3(1.2249401, -0.0420569, -0.0196376),
  vec3(-0.2249402, 1.0420571, -0.0786361),
  vec3(0.0000000, 0.0000000, 1.0982735)
);

const mat3 kDisplayP3ToAgXInset = mat3(
  vec3(0.6500467, 0.1382149, 0.0868837),
  vec3(0.2605562, 0.7459771, 0.1088309),
  vec3(0.0893971, 0.1158080, 0.8042853)
);

const mat3 kAgXOutsetToDisplayP3 = mat3(
  vec3( 1.5629056, -0.2241550, -0.1377505),
  vec3(-0.4685319,  1.2539554, -0.1354660),
  vec3(-0.0943738, -0.0298004,  1.2732165)
);

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float noise1(float x) {
  float i = floor(x);
  float f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(hash11(i), hash11(i + 1.0), f);
}

float wrapAngle(float a) {
  return a - TAU * floor(a / TAU + 0.5);
}

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

// Heat ramp: linear-sRGB targets normalized to fixed luminance, converted to Display-P3.
vec3 heatRamp(float heat, float dormant) {
  heat = clamp(heat, 0.0, 1.0);
  vec3 dimA = vec3(0.6584, 0.1683, 0.0160); // #D47222
  vec3 midA = vec3(1.0000, 0.3325, 0.0273); // #FF9C2E
  vec3 hotA = vec3(1.0000, 0.5776, 0.0802); // #FFC850
  vec3 dimD = vec3(0.0240, 0.0613, 0.2160); // cobalt / cerulean
  vec3 midD = vec3(0.1022, 0.2118, 0.6238);
  vec3 hotD = vec3(0.3368, 0.4796, 0.8550);
  vec3 dim = mix(dimA, dimD, dormant);
  vec3 mid = mix(midA, midD, dormant);
  vec3 hot = mix(hotA, hotD, dormant);
  vec3 c = (heat < 0.5) ? mix(dim, mid, heat * 2.0) : mix(mid, hot, heat * 2.0 - 1.0);
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return kSrgbToP3 * (c * (0.55 / max(lum, 1e-4)));
}

vec3 rearColor(float seed, float dormant) {
  float h = hash11(seed * 91.7 + 3.1);
  vec3 rearA = mix(vec3(0.262, 0.0356, 0.0), vec3(0.604, 0.0976, 0.0), h);
  vec3 rearD = mix(vec3(0.010, 0.024, 0.098), vec3(0.035, 0.085, 0.310), h);
  return kSrgbToP3 * mix(rearA, rearD, dormant);
}

void addLayer(
  inout vec3 rgb,
  inout float presence,
  float coverage,
  float gain,
  float depth,
  float seed,
  float dormant
) {
  coverage = max(coverage, 0.0);
  float e = gain * coverage;
  if (e <= 1e-5) return;
  float heat = clamp((log2(max(e, 1e-4)) + 2.1) / 4.9, 0.0, 1.0);
  vec3 front = heatRamp(heat, dormant);
  vec3 rear = rearColor(seed, dormant);
  vec3 col = mix(rear, front, clamp(depth, 0.0, 1.0));
  rgb += col * e;
  presence = max(presence, clamp(min(coverage, 1.0) * mix(0.18, 1.0, clamp(depth, 0.0, 1.0)), 0.0, 0.9));
}

struct OrbField {
  float r;
  float theta;
  float waveBand;
};

OrbField orbDeform(vec2 p) {
  float press = clamp(uPress, 0.0, 1.4);
  p /= (1.0 + 0.045 * press);
  p -= vec2(uCursor.x, uCursor.y) * 0.016 * clamp(uHover, 0.0, 1.0);
  p = rot2(uTilt * 0.11) * p;
  p.y -= uTilt * 0.022;

  float r = length(p);
  float theta = atan(p.y, p.x);
  float shock = clamp(uShockwave, 0.0, 1.0);
  float waveR = mix(0.08, 1.24, shock) * 0.74;
  float waveBand = exp(-pow((r - waveR) / 0.075, 2.0)) * (1.0 - shock);
  float radialDisp = waveBand * 0.065;
  radialDisp += 0.026 * sin(uTime * 28.0 + p.x * 3.0) * uEdge;
  radialDisp += clamp(uSuccess, 0.0, 1.0) * 0.022;

  OrbField f;
  f.r = r - radialDisp;
  f.theta = theta;
  f.waveBand = waveBand;
  return f;
}

vec4 evalOrb(vec2 p, float detail) {
  OrbField f = orbDeform(p);
  float dormant = clamp(uDormant, 0.0, 1.0);
  float think = clamp(uThink, 0.0, 1.0);
  float grow = smoothstep(0.0, 1.0, clamp(uSpawn, 0.0, 1.0));
  float spawnScale = mix(0.42, 1.0, grow);
  float rs = f.r / spawnScale;
  float th = f.theta;
  float waveBand = f.waveBand;

  float z = 0.0;
  if (rs < ORB_R) {
    float ratio = rs / ORB_R;
    z = sqrt(max(0.0, 1.0 - ratio * ratio));
  }
  float depth = 0.30 + 0.70 * pow(max(z, 0.0), 1.2);
  float breath = sin(uTime * TAU / mix(4.5, 6.0, dormant));

  vec3 rgb = vec3(0.0);
  float presence = 0.0;

  // 1. Volumetric core
  float coreR = 0.25 * (1.0 + 0.02 * breath) * (1.0 + 0.06 * think);
  float rg = rs / max(coreR, 1e-4);
  float coreGlow = exp(-rg * rg * 2.1);
  float coreHot = exp(-rg * rg * 7.5);
  float coreFil = exp(-pow((rs - coreR * 0.62) / 0.028, 2.0))
    * (0.55 + 0.45 * sin(th * 6.0 - uSpin * 3.0 + 1.0));
  float coreCov = (coreGlow * 0.78 + coreHot * 1.15 + coreFil * 0.42 * detail)
    * (1.0 + 0.38 * think) * grow;
  addLayer(rgb, presence, coreCov, 2.35, depth, 0.37, dormant);

  // 2. Sweep ribbons
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float thetaS = th - radians(11.0) * (1.0 + 0.35 * fi) * uSpin + fi * 1.9;
    float bandR = 0.345 + fi * 0.052
      + 0.022 * sin(thetaS * 3.0 + fi * 1.7)
      + 0.012 * sin(thetaS * 7.0 - uSpin * 1.2 + fi);
    float dd = abs(rs - bandR);
    float arcMask = 0.3 + 0.7 * smoothstep(-0.35, 0.25, sin(thetaS + fi * 2.1));
    float streak = 0.55 + 0.45 * sin(thetaS * 9.0 + fi * 3.0 + 1.2 * sin(thetaS * 2.0));
    float sweepCov = exp(-pow(dd / 0.024, 2.0)) * (0.22 + 0.5 * streak * detail) * arcMask;
    sweepCov += exp(-pow(dd / 0.0075, 2.0)) * 0.34 * streak * arcMask * detail;
    addLayer(rgb, presence, sweepCov * grow, 2.6, depth * 0.92, 0.6 + fi * 0.7, dormant);
  }

  // 3. Main broken band + thinking bright patch (once per 1.6 s)
  float thetaM = th - radians(-9.0) * uSpin;
  float mainR = 0.485 * (1.0 + 0.01 * sin(uTime * TAU / 4.5))
    + 0.006 * sin(thetaM * 5.0 + 0.4)
    + 0.035 * think * (0.5 + 0.5 * cos(thetaM - 1.1));
  float dm = abs(rs - mainR);
  float segCoord = thetaM / TAU * 14.0;
  float segId = floor(segCoord);
  float segF = fract(segCoord);
  float segOn = step(0.22, hash11(segId * 1.73 + 4.1));
  float segShape = 0.55 + 0.45 * sin(segF * PI);
  float breakup = mix(1.0, segOn * segShape, detail);
  float mainLine = exp(-pow(dm / 0.019, 2.0));
  float mainSharp = exp(-pow(dm / 0.0065, 2.0));
  float fineTex = 0.72 + 0.28 * noise1(thetaM * 14.0 + uSpin * 1.4 + 3.0);
  float daPatch = wrapAngle(thetaM - uTime * TAU / 1.6);
  float patch = 1.0 + 1.85 * think * exp(-daPatch * daPatch / 0.18);
  float mainCov = (mainLine * 0.52 * breakup * fineTex + mainSharp * 0.45 * breakup) * patch;
  addLayer(rgb, presence, mainCov * grow, 2.55, depth, 1.3, dormant);

  // 3b. Inner rail
  float thetaIn = th - radians(14.0) * 0.5 * uSpin;
  float innerR = 0.418 + 0.008 * sin(thetaIn * 3.0 + 1.3);
  float innerCov = exp(-pow(abs(rs - innerR) / 0.009, 2.0))
    * (0.35 + 0.35 * sin(thetaIn * 8.0 + 0.7)) * (0.5 + 0.5 * detail);
  addLayer(rgb, presence, innerCov * grow, 2.2, depth * 0.88, 1.6, dormant);

  // 4. Outer brackets + comb ticks
  float thetaB = th - radians(6.0) * uBracket;
  float flare = 0.045 * think * (0.5 + 0.5 * cos(thetaB - 1.2));
  float outerR = 0.585 + 0.010 * sin(thetaB * 4.0 + 0.6) + flare;
  float dOut = abs(rs - outerR);
  float secM = abs(fract(thetaB / TAU * 4.0 + 0.12) - 0.5) * 2.0;
  float arcMask = 1.0 - smoothstep(0.60, 0.78, secM);
  float bracketCov = exp(-pow(dOut / 0.014, 2.0)) * arcMask
    * (0.55 + 0.45 * noise1(thetaB * 9.0 + uTime * 0.6));
  float tickPhase = thetaB * 44.0;
  float ticks = smoothstep(0.78, 0.96, 0.5 + 0.5 * sin(tickPhase))
    * exp(-pow((rs - 0.552) / 0.030, 2.0)) * arcMask * 0.42 * detail;
  addLayer(rgb, presence, (bracketCov + ticks) * grow, 3.0, depth, 1.9, dormant);

  // 5. Radial spokes with outward pulses
  float spokeCount = 7.0;
  float sCoord = thetaM / TAU * spokeCount + 0.25;
  float sId = floor(sCoord + 0.5);
  float sF = abs(sCoord - sId);
  float spokeLine = exp(-pow(sF / 0.060, 2.0));
  float spokeOn = step(0.45, hash11(sId * 3.7 + 2.0));
  float r01 = clamp((rs - 0.16) / 0.40, 0.0, 1.0);
  float front = fract(uTime / 0.36 + hash11(sId * 1.9 + 0.4));
  float pulse = exp(-pow((r01 - front) / 0.11, 2.0));
  float spokeCov = spokeLine * spokeOn * smoothstep(0.15, 0.21, rs)
    * (1.0 - smoothstep(0.54, 0.585, rs))
    * (0.16 + 0.55 * think * pulse) * detail;
  addLayer(rgb, presence, spokeCov * grow, 1.9, depth * 0.94, 2.0, dormant);

  // 6. Shell hoops (rotating eccentric orbits)
  for (int i = 0; i < 2; i++) {
    float fi = float(i);
    float ang = uSpin * (0.55 + 0.35 * fi) + fi * 1.35 + uTilt * 0.2
      + 0.35 * sin(uTime * 0.23 + fi);
    vec2 q = rot2(ang) * (p / spawnScale);
    q.y *= (2.15 - 0.65 * fi);
    float hoop = abs(length(q) - 0.33);
    float hoopLine = exp(-pow(hoop / 0.013, 2.0));
    float hoopMod = 0.35 + 0.65 * smoothstep(-0.3, 0.6, sin(atan(q.y, q.x) * 5.0 + fi * 2.0 + uTime * 0.4));
    float shellCov = hoopLine * hoopMod * (0.38 + 0.3 * think) * (0.5 + 0.5 * detail);
    addLayer(rgb, presence, shellCov * grow, 3.2, depth, 2.3 + fi * 0.6, dormant);
  }

  // 7. Hot cluster beads
  float beadsN = 16.0;
  float bCoord = thetaM / TAU * beadsN + 0.5;
  float bId = floor(bCoord);
  float bLocal = (fract(bCoord) - 0.5) * TAU / beadsN;
  float bR = 0.485 + (hash11(bId * 1.7 + 0.9) - 0.5) * 0.09;
  float bDist = length(vec2(rs - bR, bLocal * 0.485));
  float beadOn = step(0.38, hash11(bId * 3.1 + 0.2));
  float shim = 0.65 + 0.35 * sin(uTime * (0.55 + 0.8 * hash11(bId * 5.3 + 1.1)) + bId * 0.9);
  float beadCov = exp(-bDist * bDist / 0.00035) * beadOn * shim * (0.7 + 0.5 * think) * detail;
  addLayer(rgb, presence, beadCov * grow, 5.0, depth * 1.05, 3.1, dormant);

  // 8. Limb + rim atmosphere
  float limb = exp(-pow((rs - ORB_R * 0.97) / 0.055, 2.0)) * (0.4 + 0.6 * sqrt(max(z, 0.0)));
  float rimPattern = 0.72 + 0.28 * sin(th * 3.0 + uSpin * 0.8);
  float rimCov = limb * rimPattern * (0.55 + 0.35 * think);
  addLayer(rgb, presence, rimCov * grow, 3.4, depth, 4.4, dormant);

  // 9. Shockwave radial band
  float shock = clamp(uShockwave, 0.0, 1.0);
  if (shock > 0.001 && shock < 0.999) {
    float waveBandE = waveBand * 0.9;
    addLayer(rgb, presence, waveBandE, 3.0, 0.86, 5.1, dormant);
  }

  // 10. Success emerald outer-rim pulse
  float suc = clamp(uSuccess, 0.0, 1.0);
  if (suc > 0.001) {
    vec3 emerald = vec3(0.018, 0.560, 0.275);
    float ep = 0.585 + 0.020 * suc;
    float emRing = exp(-pow((abs(f.r) - ep) / 0.021, 2.0));
    rgb += emerald * (1.0 + 0.25 * suc) * emRing * 2.4 * suc * grow;
    presence = max(presence, clamp(emRing * suc * 0.8, 0.0, 0.85));
    rgb += emerald * suc * 0.55 * exp(-pow((rs - 0.56) / 0.05, 2.0)) * grow;
  }

  // 11. Pointer proximity glow / ripple
  float hover = clamp(uHover, 0.0, 1.0);
  vec2 cP = vec2(uCursor.x, uCursor.y) * 0.75;
  float cdist = distance(p, cP);
  float cvel = length(uCursorVel);
  float ripple = sin(cdist * 22.0 - uTime * 18.0) * exp(-cdist * 3.0) * min(cvel * 0.006, 0.04);
  float hoverGlow = hover * exp(-cdist * cdist / 0.28) * 0.35 + max(ripple, 0.0) * 0.6;
  if (hoverGlow > 0.0005) {
    rgb += heatRamp(0.9, dormant) * hoverGlow * 1.4;
    presence = max(presence, clamp(hoverGlow, 0.0, 0.6));
  }

  // 12. Dormant / thinking status ring (r ~ 0.665 on the 72 px canvas)
  if (uRingKind > 0.5) {
    float ringR = 0.665 + 0.006 * sin(uTime * TAU / 6.0);
    float dr = abs(f.r - ringR);
    float line = exp(-pow(dr / 0.0125, 2.0));
    vec3 ringCol = vec3(0.0);
    float ringA = 0.0;
    if (uRingKind < 1.5) {
      float arc = smoothstep(0.55, 0.92, 0.5 + 0.5 * cos(f.theta - uSpin * 4.2));
      ringCol = heatRamp(0.82, 1.0);
      ringA = line * (0.25 + 0.75 * arc) * 0.9;
    } else if (uRingKind < 2.5) {
      ringCol = vec3(0.963, 0.164, 0.235) * 1.35;
      ringA = line * (0.8 + 0.2 * sin(uTime * 2.4));
    } else if (uRingKind < 3.5) {
      float ringPulse = 0.35 + 0.55 * (0.5 + 0.5 * sin(uTime * TAU / 2.4 - PI * 0.5));
      ringCol = heatRamp(0.62, 0.0);
      ringA = line * ringPulse;
    } else if (uRingKind < 4.5) {
      ringCol = heatRamp(0.62, 0.0);
      ringA = line * 0.6;
    } else {
      ringCol = heatRamp(0.72, 1.0);
      ringA = line * 0.85;
    }
    rgb += ringCol * ringA * 2.6;
    presence = max(presence, clamp(ringA * 0.9, 0.0, 0.9));
  }

  // Soft atmosphere halo
  rgb += heatRamp(0.5, dormant) * 0.05 * exp(-rs * rs / 0.42) * grow * (1.0 + 0.4 * think);
  presence = max(presence, clamp(exp(-rs * rs / 0.34) * 0.28 * grow, 0.0, 0.4));

  return vec4(rgb, presence);
}

vec3 applyDisplayP3AgX(vec3 colorP3, float punchPower, float punchSat) {
  const float kMinEV = -12.473931188;
  const float kMaxEV = 4.026068812;
  const float kInvDynRange = 1.0 / (4.026068812 + 12.473931188);
  const float kXPivot = 10.0 / 16.5;
  const float kYPivot = 0.489437090;
  const float kInvPower = 1.0 / 1.5;
  const float kD = (4.0 / 55.0) * -20.0;
  const float kE = (4.0 / 55.0) * 33.0;

  vec3 c = max(colorP3, vec3(2e-10));
  c = max(kDisplayP3ToAgXInset * c, vec3(1e-10));
  c = clamp((log2(c) - kMinEV) * kInvDynRange, 0.0, 1.0);

  vec3 hi = step(vec3(kXPivot), c);
  vec3 a = mix(vec3(-1.14417497), vec3(0.90496843), hi);
  vec3 b = mix(vec3(35.35595271), vec3(-27.96427282), hi);
  vec3 k = mix(vec3(-58.33732198), vec3(46.14105016), hi);
  vec3 denom = pow(abs(1.0 + a * (c - kXPivot) * sqrt(abs(b + k * c))), vec3(kInvPower));
  c = clamp(vec3(kYPivot) + (kD + kE * c) / max(denom, vec3(1e-6)), 0.0, 1.0);

  if (abs(punchPower - 1.0) > 1e-3 || abs(punchSat - 1.0) > 1e-3) {
    c = pow(max(c, vec3(0.0)), vec3(punchPower));
    float luma = dot(c, kLumaRec2020);
    c = clamp(vec3(luma) + punchSat * (c - vec3(luma)), 0.0, 1.0);
  }

  vec3 lin = pow(c, vec3(2.4));
  return clamp(kAgXOutsetToDisplayP3 * lin, 0.0, 1.0);
}

vec3 encodeSrgb(vec3 lin) {
  vec3 lo = lin * 12.92;
  vec3 hi = 1.055 * pow(max(lin, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, lo, step(lin, vec3(0.0031308)));
}

void main() {
  vec2 p = vec2(vUv.x * 2.0 - 1.0, (1.0 - vUv.y) * 2.0 - 1.0);

  vec4 mainCol = evalOrb(p, 1.0);

  // Soft bloom: two rings of low-detail samples; halation reuses the wide ring.
  vec3 bloomNear = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    float a = float(i) * (TAU / 8.0) + 0.3;
    bloomNear += evalOrb(p + vec2(cos(a), sin(a)) * 0.105, 0.0).rgb;
  }
  bloomNear *= 0.125;

  vec3 bloomWide = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float a = float(i) * (TAU / 4.0) + 0.8;
    bloomWide += evalOrb(p + vec2(cos(a), sin(a)) * 0.21, 0.0).rgb;
  }
  bloomWide *= 0.25;

  vec3 bloomRGB = mix(bloomNear, bloomWide, 0.32) * 0.85;
  float halLuma = dot(bloomWide, kLumaP3);
  float halMask = smoothstep(1.15 * 0.65, 1.15 * 2.4, halLuma);
  vec3 halRGB = bloomWide * halMask * vec3(1.00, 0.14, 0.01);

  float isLight = step(0.5, uLight);
  float bloomInt = 0.22 * mix(1.0, 0.25, isLight);
  float halInt = 0.16 * mix(1.0, 0.35, isLight);

  vec3 hdr = mix(mainCol.rgb, bloomRGB, bloomInt) + halInt * halRGB;

  vec3 p3 = applyDisplayP3AgX(max(hdr, vec3(0.0)), 1.22, 1.18);
  // Canvas is sRGB: convert linear Display-P3 -> linear sRGB, then encode.
  vec3 linSrgb = clamp(kP3ToSrgb * p3, 0.0, 1.0);
  float peak = max(linSrgb.r, max(linSrgb.g, linSrgb.b));
  if (peak > 1.0) linSrgb /= peak;
  vec3 c = encodeSrgb(linSrgb);

  float maxRGB = max(c.r, max(c.g, c.b));
  float heatMask = smoothstep(0.12, 0.60, max(linSrgb.r, max(linSrgb.g, linSrgb.b)));
  float aStrand = 0.92 * smoothstep(0.0, 0.30, mainCol.a) * heatMask;
  float alphaFloor = clamp(maxRGB, 0.0, 1.0);
  float edgeFade = 1.0 - smoothstep(0.80, 0.98, max(abs(p.x), abs(p.y)));
  float alpha = max(min(aStrand, min(maxRGB * 1.25, 0.90)), alphaFloor) * edgeFade;
  c *= edgeFade;
  fragColor = vec4(c, alpha);
}
`;
