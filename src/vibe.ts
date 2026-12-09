/**
 * Live WebGL plasma / caustic backdrop inspired by Yandex Music "My Vibe".
 *
 * Renders an organic domain-warped light field tinted by the active cover
 * colour and gently driven by bass & energy when playing. Runs only while
 * Now Playing is open and stops immediately when closed or paused.
 */

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision highp float;
varying vec2 v_uv;

uniform vec2 u_res;
uniform float u_time;
uniform vec3 u_color;
uniform vec3 u_accent;
uniform float u_bass;
uniform float u_energy;
uniform float u_kick;
uniform float u_dark;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.52;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p = rot * p * 2.05;
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * u_res) / min(u_res.x, u_res.y);
  // Насос на бите: картинка чуть дышит вместе с басом и киком.
  uv *= 1.0 - u_bass * 0.05 - u_kick * 0.05;
  float t = u_time;

  // Domain-warped organic flow, stretched subtly on beats.
  float flowScale = 1.45 - u_kick * 0.12;
  vec2 q = vec2(
    fbm(uv * flowScale + vec2(0.0, t * 0.16)),
    fbm(uv * flowScale + vec2(5.2, -t * 0.13))
  );
  vec2 r = vec2(
    fbm(uv * 1.85 + 2.25 * q + vec2(t * 0.14, 1.7)),
    fbm(uv * 1.85 + 2.25 * q + vec2(8.3, -t * 0.11))
  );
  float f = fbm(uv * 1.3 + 1.85 * r);

  // Radial light rays & caustic ribbons reacting to bass + kick transients.
  vec2 center = uv - vec2(-0.18, 0.04);
  float dist = length(center);
  float angle = atan(center.y, center.x);

  float warpDist = dist + 0.34 * (f - 0.5) + 0.15 * (q.x - 0.5);
  float pulse = 0.34 + u_bass * 0.30 + u_kick * 0.20;
  float ridge1 = exp(-abs(warpDist - pulse) * (9.0 - u_kick * 3.0));
  float ridge2 = exp(-abs(warpDist - (pulse + 0.24)) * 7.5) * (0.55 + u_kick * 0.40);

  float rays = pow(max(0.0, noise(vec2(angle * 3.2 + t * 0.18, dist * 1.15 - t * 0.11))), 2.2);
  float halo = exp(-dist * (1.42 - u_energy * 0.55 - u_bass * 0.45));

  vec3 baseDark = mix(vec3(0.045, 0.045, 0.065), u_color * 0.18, 0.7);
  vec3 baseLight = mix(vec3(0.96, 0.95, 0.98), u_color * 0.28 + 0.72, 0.6);
  vec3 bg = mix(baseLight, baseDark, u_dark);

  vec3 midGlow = mix(u_color, u_accent, r.x * 0.48 + u_kick * 0.18);
  float glowStrength = halo * (0.42 + 0.42 * f + u_bass * 0.55 + u_kick * 0.60) + rays * halo * (0.32 + u_energy * 0.45);
  vec3 col = mix(bg, midGlow, clamp(glowStrength * (u_dark > 0.5 ? 0.88 : 0.46), 0.0, 0.94));

  // Silk caustic highlights synced to beats.
  vec3 caustic = mix(u_color, vec3(1.0), u_dark > 0.5 ? (0.48 + u_kick * 0.28) : 0.25);
  float causticGain = ridge1 * (0.28 + u_bass * 0.50 + u_kick * 0.80) + ridge2 * (0.20 + u_kick * 0.50);
  col += caustic * causticGain * (u_dark > 0.5 ? 1.0 : 0.40);

  // Soft vignette for crisp text readability.
  float vig = smoothstep(1.38, 0.34, length(uv));
  col = mix(bg, col, 0.55 + 0.45 * vig);

  gl_FragColor = vec4(col, 1.0);
}
`;

export class VibeRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGLRenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private raf = 0;
  private active = false;
  private phase = 0;
  private lastTick = 0;
  private hasInitialColors = false;

  private color: [number, number, number] = [0.43, 0.37, 0.97];
  private targetColor: [number, number, number] = [0.43, 0.37, 0.97];
  private accent: [number, number, number] = [0.65, 0.38, 0.88];
  private targetAccent: [number, number, number] = [0.65, 0.38, 0.88];
  private bass = 0;
  private energy = 0;
  private kick = 0;
  private renderBass = 0;
  private renderEnergy = 0;
  private renderKick = 0;
  private dark = 1;
  private targetDark = 1;
  private playing = false;
  private animated = true;

  private uniforms: {
    res: WebGLUniformLocation | null;
    time: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    accent: WebGLUniformLocation | null;
    bass: WebGLUniformLocation | null;
    energy: WebGLUniformLocation | null;
    kick: WebGLUniformLocation | null;
    dark: WebGLUniformLocation | null;
  } | null = null;

  attach(canvas: HTMLCanvasElement | null): void {
    if (!canvas || this.canvas === canvas) return;
    this.canvas = canvas;
    this.gl = null;
    this.program = null;
    this.initGl(canvas);
  }

  setColors(primaryHex: string, accentHex?: string | null): void {
    const c = hexToRgb01(primaryHex) ?? [0.43, 0.37, 0.97];
    const a: [number, number, number] = (accentHex && hexToRgb01(accentHex)) || [
      Math.min(1, c[0] * 0.75 + 0.25),
      Math.min(1, c[1] * 0.8 + 0.12),
      Math.min(1, c[2] * 0.75 + 0.22),
    ];
    this.targetColor = c;
    this.targetAccent = a;
    if (!this.hasInitialColors) {
      this.color = [...c];
      this.accent = [...a];
      this.hasInitialColors = true;
    }
    if (this.active && !this.raf) this.drawFrame(0);
  }

  setTheme(dark: boolean): void {
    this.targetDark = dark ? 1 : 0;
    if (!this.active) this.dark = this.targetDark;
    if (this.active && !this.raf) this.drawFrame(0);
  }

  setAudio(bass: number, energy: number, playing: boolean, kick = 0): void {
    this.bass = bass;
    this.energy = energy;
    this.kick = kick;
    this.playing = playing;
  }

  start(animated = true): void {
    this.animated = animated;
    this.active = true;
    this.lastTick = performance.now();
    if (!this.gl && this.canvas) this.initGl(this.canvas);
    this.drawFrame(0);
    if (animated && !this.raf) {
      let lastDraw = performance.now();
      const loop = (now: number) => {
        if (!this.active || !this.animated) {
          this.raf = 0;
          return;
        }
    // ~30 fps: метрики приходят каждые ~32 мс, чаще рендерить незачем.
    const minStep = 30;
        if (now - lastDraw >= minStep) {
          lastDraw = now;
          const dt = Math.min(0.08, Math.max(0, (now - this.lastTick) / 1000));
          this.lastTick = now;
          this.drawFrame(dt);
        }
        this.raf = requestAnimationFrame(loop);
      };
      this.raf = requestAnimationFrame(loop);
    }
  }

  stop(): void {
    this.active = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private initGl(canvas: HTMLCanvasElement): void {
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
    });
    if (!gl) return;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    this.gl = gl;
    this.program = prog;
    this.uniforms = {
      res: gl.getUniformLocation(prog, 'u_res'),
      time: gl.getUniformLocation(prog, 'u_time'),
      color: gl.getUniformLocation(prog, 'u_color'),
      accent: gl.getUniformLocation(prog, 'u_accent'),
      bass: gl.getUniformLocation(prog, 'u_bass'),
      energy: gl.getUniformLocation(prog, 'u_energy'),
      kick: gl.getUniformLocation(prog, 'u_kick'),
      dark: gl.getUniformLocation(prog, 'u_dark'),
    };
  }

  private drawFrame(dt: number): void {
    const canvas = this.canvas;
    const gl = this.gl;
    const prog = this.program;
    const u = this.uniforms;
    if (!canvas || !gl || !prog || !u) return;

    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    // Render at 0.38x resolution: velvety smooth plasma with low Retina GPU fill cost.
    const w = Math.max(2, Math.round(rect.width * 0.38));
    const h = Math.max(2, Math.round(rect.height * 0.38));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    // Smooth colour & theme transitions (~1s blend on track or theme change).
    const colorBlend = dt > 0 ? 1 - Math.exp(-dt * 3.0) : 1;
    for (let i = 0; i < 3; i += 1) {
      this.color[i] += (this.targetColor[i] - this.color[i]) * colorBlend;
      this.accent[i] += (this.targetAccent[i] - this.accent[i]) * colorBlend;
    }
    this.dark += (this.targetDark - this.dark) * colorBlend;

    // Один проход сглаживания: AudioGraph уже сгладил метрики, поэтому атака
    // мгновенная, а релиз короткий — второе сглаживание давало заметный лаг.
    const tBass = this.playing ? this.bass : 0;
    const tEnergy = this.playing ? this.energy : 0;
    const tKick = this.playing ? this.kick : 0;
    const release = dt > 0 ? Math.min(1, dt * 9) : 1;
    this.renderBass += (tBass - this.renderBass) * (tBass > this.renderBass ? 1 : release);
    this.renderEnergy += (tEnergy - this.renderEnergy) * (tEnergy > this.renderEnergy ? 1 : release * 0.7);
    this.renderKick += (tKick - this.renderKick) * (tKick > this.renderKick ? 1 : release);

    // Скорость потока почти постоянная: энергия лишь мягко её поднимает.
    // Пульс на битах даёт амплитуды (ridge/halo реагируют на u_bass/u_kick),
    // а не разгон поля — иначе фон «живёт своей жизнью».
    const speed = this.playing ? 0.55 + this.renderEnergy * 0.85 : 0.12;
    this.phase += dt * speed;

    gl.viewport(0, 0, w, h);
    gl.useProgram(prog);
    gl.uniform2f(u.res, w, h);
    gl.uniform1f(u.time, this.phase);
    gl.uniform3fv(u.color, this.color);
    gl.uniform3fv(u.accent, this.accent);
    gl.uniform1f(u.bass, this.renderBass);
    gl.uniform1f(u.energy, this.renderEnergy);
    gl.uniform1f(u.kick, this.renderKick);
    gl.uniform1f(u.dark, this.dark);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function hexToRgb01(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length !== 6) return null;
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
