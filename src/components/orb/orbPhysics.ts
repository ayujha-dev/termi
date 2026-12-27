export interface RK4SpringOptions {
  value?: number;
  velocity?: number;
  target?: number;
  stiffness?: number;
  damping?: number;
}

export class RK4Spring {
  value: number;
  velocity: number;
  target: number;
  stiffness: number;
  damping: number;

  constructor({
    value = 0,
    velocity = 0,
    target = 0,
    stiffness = 280,
    damping = 26,
  }: RK4SpringOptions = {}) {
    this.value = value;
    this.velocity = velocity;
    this.target = target;
    this.stiffness = stiffness;
    this.damping = damping;
  }

  step(dt: number): number {
    const h = Math.min(Math.max(dt, 0), 1 / 20);
    if (h <= 0) return this.value;

    const k = this.stiffness;
    const c = this.damping;
    const tgt = this.target;
    const accel = (x: number, v: number) => -k * (x - tgt) - c * v;

    const x1 = this.value;
    const v1 = this.velocity;
    const a1 = accel(x1, v1);

    const x2 = x1 + 0.5 * h * v1;
    const v2 = v1 + 0.5 * h * a1;
    const a2 = accel(x2, v2);

    const x3 = x1 + 0.5 * h * v2;
    const v3 = v1 + 0.5 * h * a2;
    const a3 = accel(x3, v3);

    const x4 = x1 + h * v3;
    const v4 = v1 + h * a3;
    const a4 = accel(x4, v4);

    this.value += (h / 6) * (v1 + 2 * v2 + 2 * v3 + v4);
    this.velocity += (h / 6) * (a1 + 2 * a2 + 2 * a3 + a4);
    return this.value;
  }

  get isSettled(): boolean {
    return (
      Math.abs(this.value - this.target) < 0.0005 &&
      Math.abs(this.velocity) < 0.0005
    );
  }

  kick(velocity: number, value = 0, target = 0) {
    this.value = value;
    this.velocity = velocity;
    this.target = target;
  }
}

export class RK4Spring2D {
  x: RK4Spring;
  y: RK4Spring;

  constructor(
    stiffness = 260,
    damping = 24,
    value: [number, number] = [0, 0]
  ) {
    this.x = new RK4Spring({ value: value[0], stiffness, damping });
    this.y = new RK4Spring({ value: value[1], stiffness, damping });
  }

  step(dt: number): [number, number] {
    return [this.x.step(dt), this.y.step(dt)];
  }

  get isSettled(): boolean {
    return this.x.isSettled && this.y.isSettled;
  }
}

export interface OrbSimTargets {
  thinking: boolean;
  dormant: boolean;
}

export interface OrbUniformSnapshot {
  time: number;
  spin: number;
  bracket: number;
  think: number;
  dormant: number;
  spawn: number;
  hover: number;
  press: number;
  shockwave: number;
  success: number;
  tilt: number;
  edge: number;
  cursorX: number;
  cursorY: number;
  cursorVelX: number;
  cursorVelY: number;
}

const THINK_CROSSFADE_TAU = 0.4 / 3;
const MODE_CROSSFADE_TAU = 0.28;

export class OrbSimulation {
  readonly spawn = new RK4Spring({
    value: 0,
    target: 1,
    stiffness: 28,
    damping: 10.6,
  });
  readonly hover = new RK4Spring({ stiffness: 280, damping: 24 });
  readonly press = new RK4Spring({ stiffness: 420, damping: 28 });
  readonly shockwave = new RK4Spring({ stiffness: 160, damping: 14 });
  readonly edgeBounce = new RK4Spring({ stiffness: 320, damping: 14 });
  readonly successPulse = new RK4Spring({ stiffness: 75, damping: 17.3 });
  readonly attentiveTilt = new RK4Spring({ stiffness: 48, damping: 13.8 });
  readonly parallax = new RK4Spring2D(240, 22);

  clock = 0;
  spinTime = 0;
  bracketTime = 0;
  thinkWeight = 0;
  dormantMix = 0;

  cursorX = 0;
  cursorY = 0;
  cursorTargetX = 0;
  cursorTargetY = 0;
  cursorVelX = 0;
  cursorVelY = 0;

  private readonly snapshotBuf: OrbUniformSnapshot = {
    time: 0,
    spin: 0,
    bracket: 0,
    think: 0,
    dormant: 0,
    spawn: 0,
    hover: 0,
    press: 0,
    shockwave: 0,
    success: 0,
    tilt: 0,
    edge: 0,
    cursorX: 0,
    cursorY: 0,
    cursorVelX: 0,
    cursorVelY: 0,
  };

  skipIntro() {
    this.spawn.value = 1;
    this.spawn.velocity = 0;
    this.spawn.target = 1;
  }

  snapMode(dormant: boolean) {
    this.dormantMix = dormant ? 1 : 0;
  }

  setPress(down: boolean) {
    this.press.target = down ? 1 : 0;
  }

  setHover(active: boolean, x: number, y: number) {
    this.hover.target = active ? 1 : 0;
    this.parallax.x.target = active ? Math.max(-1, Math.min(1, x)) : 0;
    this.parallax.y.target = active ? Math.max(-1, Math.min(1, y)) : 0;
    this.cursorTargetX = active ? Math.max(-1, Math.min(1, x)) : 0;
    this.cursorTargetY = active ? Math.max(-1, Math.min(1, y)) : 0;
  }

  triggerShockwave() {
    this.shockwave.kick(5.5, 0, 1);
  }

  triggerSuccess() {
    this.successPulse.kick(24, 0, 0);
  }

  triggerTilt() {
    this.attentiveTilt.kick(18, 0, 0);
  }

  triggerEdgeBounce() {
    this.edgeBounce.kick(6, 0, 0);
  }

  private settleZero(spring: RK4Spring) {
    if (spring.isSettled && spring.target === 0) {
      spring.value = 0;
      spring.velocity = 0;
    }
  }

  step(dt: number, targets: OrbSimTargets) {
    this.clock += dt;

    const thinkTarget = targets.thinking ? 1 : 0;
    const dormantTarget = targets.dormant ? 1 : 0;
    this.thinkWeight +=
      (thinkTarget - this.thinkWeight) * (1 - Math.exp(-dt / THINK_CROSSFADE_TAU));
    this.dormantMix +=
      (dormantTarget - this.dormantMix) * (1 - Math.exp(-dt / MODE_CROSSFADE_TAU));

    const baseRate = 1 - 0.45 * this.dormantMix;
    const spinRate = baseRate * (1 + 0.8 * this.thinkWeight);
    this.spinTime += spinRate * dt;
    this.bracketTime += spinRate * dt;

    this.spawn.step(dt);
    this.hover.step(dt);
    this.press.step(dt);
    this.shockwave.step(dt);
    if (this.shockwave.isSettled && this.shockwave.target > 0.5) {
      this.shockwave.value = 0;
      this.shockwave.target = 0;
      this.shockwave.velocity = 0;
    }
    this.edgeBounce.step(dt);
    this.settleZero(this.edgeBounce);

    this.successPulse.step(dt);
    if (
      this.successPulse.isSettled &&
      this.successPulse.target === 0
    ) {
      this.successPulse.value = 0;
      this.successPulse.velocity = 0;
    }
    this.attentiveTilt.step(dt);
    if (
      this.attentiveTilt.isSettled &&
      this.attentiveTilt.target === 0
    ) {
      this.attentiveTilt.value = 0;
      this.attentiveTilt.velocity = 0;
    }
    this.parallax.step(dt);

    const follow = 1 - Math.exp(-dt / 0.07);
    const prevX = this.cursorX;
    const prevY = this.cursorY;
    this.cursorX += (this.cursorTargetX - this.cursorX) * follow;
    this.cursorY += (this.cursorTargetY - this.cursorY) * follow;
    const invDt = dt > 1e-4 ? 1 / dt : 0;
    const rawVX = (this.cursorX - prevX) * invDt;
    const rawVY = (this.cursorY - prevY) * invDt;
    const velSmooth = 1 - Math.exp(-dt / 0.05);
    this.cursorVelX += (rawVX - this.cursorVelX) * velSmooth;
    this.cursorVelY += (rawVY - this.cursorVelY) * velSmooth;
    if (!targets.thinking && this.hover.value < 0.002) {
      this.cursorVelX *= 0.8;
      this.cursorVelY *= 0.8;
    }
    if (Math.abs(this.cursorVelX) < 0.002) this.cursorVelX = 0;
    if (Math.abs(this.cursorVelY) < 0.002) this.cursorVelY = 0;
  }

  snapshot(): OrbUniformSnapshot {
    const out = this.snapshotBuf;
    out.time = this.clock;
    out.spin = this.spinTime;
    out.bracket = this.bracketTime;
    out.think = this.thinkWeight;
    out.dormant = this.dormantMix;
    out.spawn = Math.min(Math.max(this.spawn.value, 0), 1);
    out.hover = Math.min(Math.max(this.hover.value, 0), 1);
    out.press = Math.min(Math.max(this.press.value, 0), 1.4);
    out.shockwave = Math.min(Math.max(this.shockwave.value, 0), 1);
    out.success = Math.min(Math.max(this.successPulse.value, 0), 1);
    out.tilt = Math.min(Math.max(this.attentiveTilt.value, -1), 1);
    out.edge = Math.min(Math.max(this.edgeBounce.value, -1.5), 1.5);
    out.cursorX = this.cursorX;
    out.cursorY = this.cursorY;
    out.cursorVelX = this.cursorVelX;
    out.cursorVelY = this.cursorVelY;
    return out;
  }

  isHot(targets: OrbSimTargets): boolean {
    const thinkTarget = targets.thinking ? 1 : 0;
    const dormantTarget = targets.dormant ? 1 : 0;
    return (
      Math.abs(thinkTarget - this.thinkWeight) > 0.002 ||
      Math.abs(dormantTarget - this.dormantMix) > 0.002 ||
      targets.thinking ||
      !this.spawn.isSettled ||
      !this.hover.isSettled ||
      this.hover.target > 0.5 ||
      !this.press.isSettled ||
      this.press.target > 0.5 ||
      !this.shockwave.isSettled ||
      shockwaveActive(this.shockwave) ||
      !this.edgeBounce.isSettled ||
      successActive(this.successPulse) ||
      tiltActive(this.attentiveTilt) ||
      !this.parallax.isSettled ||
      Math.abs(this.cursorVelX) > 0.02 ||
      Math.abs(this.cursorVelY) > 0.02
    );
  }
}

function shockwaveActive(s: RK4Spring): boolean {
  return !s.isSettled || s.target > 0.5;
}

function successActive(s: RK4Spring): boolean {
  return !s.isSettled || Math.abs(s.value) > 0.001;
}

function tiltActive(s: RK4Spring): boolean {
  return !s.isSettled || Math.abs(s.value) > 0.001;
}
