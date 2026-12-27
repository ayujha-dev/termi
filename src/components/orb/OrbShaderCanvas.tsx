import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { OrbSimulation, type OrbSimTargets } from "./orbPhysics";
import { ORB_FRAGMENT_SHADER, ORB_VERTEX_SHADER } from "./orbShader";

const CANVAS_CSS_PX = 72;
const MAX_DPR = 2;
const IDLE_INTERVAL_MS = 1000 / 16;

export type OrbCue = "pulse" | "tilt" | "shockwave";

export interface OrbHandle {
  setPress: (down: boolean) => void;
  setPointer: (active: boolean, x: number, y: number) => void;
  fireCue: (cue: OrbCue) => void;
}

export interface OrbShaderCanvasProps {
  mode: "active" | "dormant";
  thinking: boolean;
  /** 0 none, 1 thinking arc, 2 conflict, 3 upstream drifted, 4 behind, 5 ahead */
  ringKind: number;
  isLight: boolean;
  fallback: ReactNode;
}

const UNIFORM_NAMES = [
  "uTime",
  "uSpin",
  "uBracket",
  "uThink",
  "uDormant",
  "uSpawn",
  "uHover",
  "uPress",
  "uShockwave",
  "uSuccess",
  "uTilt",
  "uEdge",
  "uCursor",
  "uCursorVel",
  "uLight",
  "uRingKind",
] as const;

type UniformName = (typeof UNIFORM_NAMES)[number];
type UniformMap = Partial<Record<UniformName, WebGLUniformLocation | null>>;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, ORB_VERTEX_SHADER);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, ORB_FRAGMENT_SHADER);
  if (!fs) {
    gl.deleteShader(vs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

export const OrbShaderCanvas = forwardRef<OrbHandle, OrbShaderCanvasProps>(
  function OrbShaderCanvas({ mode, thinking, ringKind, isLight, fallback }, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const glRef = useRef<WebGL2RenderingContext | null>(null);
    const programRef = useRef<WebGLProgram | null>(null);
    const vaoRef = useRef<WebGLVertexArrayObject | null>(null);
    const uniformsRef = useRef<UniformMap>({});
    const [failed, setFailed] = useState(false);

    const simRef = useRef<OrbSimulation | null>(null);
    if (!simRef.current) {
      simRef.current = new OrbSimulation();
    }

    const targetsRef = useRef<OrbSimTargets>({
      thinking,
      dormant: mode === "dormant",
    });
    const ringKindRef = useRef(ringKind);
    const lightRef = useRef(isLight ? 1 : 0);
    const reducedRef = useRef(false);
    const controlRef = useRef<{
      wake: () => void;
      nudge: () => void;
      staticDraw: () => void;
    } | null>(null);

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const gl = canvas.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "low-power",
      }) as WebGL2RenderingContext | null;
      if (!gl) {
        setFailed(true);
        return;
      }

      const program = createProgram(gl);
      if (!program) {
        setFailed(true);
        return;
      }

      const vao = gl.createVertexArray();
      const uniforms: UniformMap = {};
      for (const name of UNIFORM_NAMES) {
        uniforms[name] = gl.getUniformLocation(program, name);
      }

      glRef.current = gl;
      programRef.current = program;
      vaoRef.current = vao;
      uniformsRef.current = uniforms;

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.clearColor(0, 0, 0, 0);

      const sim = simRef.current!;
      const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      reducedRef.current = reducedQuery.matches;

      let lastDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const resizeBackingStore = (): boolean => {
        const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
        const px = Math.max(1, Math.round(CANVAS_CSS_PX * dpr));
        if (canvas.width !== px || canvas.height !== px) {
          canvas.width = px;
          canvas.height = px;
          lastDpr = dpr;
          return true;
        }
        const changed = dpr !== lastDpr;
        lastDpr = dpr;
        return changed;
      };
      resizeBackingStore();

      let disposed = false;
      let rafId = 0;
      let idleTimer = 0;
      let running = false;
      let lastTs = 0;

      const canRun = () =>
        !disposed &&
        !reducedRef.current &&
        document.visibilityState === "visible" &&
        document.hasFocus();

      const draw = (dt: number) => {
        if (disposed || gl.isContextLost()) return;
        if (dt > 0) {
          sim.step(dt, targetsRef.current);
        }
        const s = sim.snapshot();
        gl.useProgram(program);
        gl.bindVertexArray(vao);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const u = uniforms;
        if (u.uTime) gl.uniform1f(u.uTime, s.time);
        if (u.uSpin) gl.uniform1f(u.uSpin, s.spin);
        if (u.uBracket) gl.uniform1f(u.uBracket, s.bracket);
        if (u.uThink) gl.uniform1f(u.uThink, s.think);
        if (u.uDormant) gl.uniform1f(u.uDormant, s.dormant);
        if (u.uSpawn) gl.uniform1f(u.uSpawn, s.spawn);
        if (u.uHover) gl.uniform1f(u.uHover, s.hover);
        if (u.uPress) gl.uniform1f(u.uPress, s.press);
        if (u.uShockwave) gl.uniform1f(u.uShockwave, s.shockwave);
        if (u.uSuccess) gl.uniform1f(u.uSuccess, s.success);
        if (u.uTilt) gl.uniform1f(u.uTilt, s.tilt);
        if (u.uEdge) gl.uniform1f(u.uEdge, s.edge);
        if (u.uCursor) gl.uniform2f(u.uCursor, s.cursorX, s.cursorY);
        if (u.uCursorVel)
          gl.uniform2f(u.uCursorVel, s.cursorVelX, s.cursorVelY);
        if (u.uLight) gl.uniform1f(u.uLight, lightRef.current);
        if (u.uRingKind) gl.uniform1f(u.uRingKind, ringKindRef.current);

        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
      };

      const tick = (ts: number) => {
        rafId = 0;
        if (!canRun()) {
          running = false;
          return;
        }
        const dt = lastTs > 0 ? Math.min(Math.max((ts - lastTs) / 1000, 0), 0.05) : 0;
        lastTs = ts;
        draw(dt);
        if (disposed) return;

        const hot = sim.isHot(targetsRef.current);
        if (hot) {
          rafId = window.requestAnimationFrame(tick);
        } else {
          idleTimer = window.setTimeout(() => {
            idleTimer = 0;
            if (!canRun()) {
              running = false;
              return;
            }
            rafId = window.requestAnimationFrame(tick);
          }, IDLE_INTERVAL_MS);
        }
      };

      const wake = () => {
        if (running || !canRun()) return;
        running = true;
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      };

      const nudge = () => {
        if (!running) {
          wake();
          return;
        }
        if (idleTimer) {
          window.clearTimeout(idleTimer);
          idleTimer = 0;
          lastTs = 0;
          if (!rafId) {
            rafId = window.requestAnimationFrame(tick);
          }
        }
      };

      const pause = () => {
        running = false;
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (idleTimer) {
          window.clearTimeout(idleTimer);
          idleTimer = 0;
        }
        lastTs = 0;
      };

      const staticDraw = () => {
        sim.skipIntro();
        sim.thinkWeight = targetsRef.current.thinking ? 1 : 0;
        sim.dormantMix = targetsRef.current.dormant ? 1 : 0;
        draw(0);
      };

      controlRef.current = { wake, nudge, staticDraw };

      const syncLoopState = () => {
        if (reducedRef.current) {
          pause();
          staticDraw();
          return;
        }
        if (document.visibilityState === "visible" && document.hasFocus()) {
          wake();
        } else {
          pause();
        }
      };

      const onVisibility = () => syncLoopState();
      const onFocus = () => syncLoopState();
      const onBlur = () => pause();
      const onReducedChange = () => {
        reducedRef.current = reducedQuery.matches;
        syncLoopState();
      };
      const onResize = () => {
        if (!resizeBackingStore()) return;
        if (reducedRef.current) staticDraw();
        else nudge();
      };
      const onContextLost = (e: Event) => {
        e.preventDefault();
        disposed = true;
        pause();
        setFailed(true);
      };

      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
      window.addEventListener("resize", onResize);
      reducedQuery.addEventListener("change", onReducedChange);
      canvas.addEventListener("webglcontextlost", onContextLost);

      if (reducedRef.current) {
        pause();
        staticDraw();
      } else if (document.visibilityState === "visible" && document.hasFocus()) {
        wake();
      } else {
        // Draw one static frame so the orb stays visible at 0% GPU if opened unfocused.
        pause();
        staticDraw();
      }

      return () => {
        disposed = true;
        controlRef.current = null;
        pause();
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("resize", onResize);
        reducedQuery.removeEventListener("change", onReducedChange);
        canvas.removeEventListener("webglcontextlost", onContextLost);

        if (vao) gl.deleteVertexArray(vao);
        gl.deleteProgram(program);
        glRef.current = null;
        programRef.current = null;
        vaoRef.current = null;
        uniformsRef.current = {};
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      };
    }, []);

    // Sync reactive props into the imperative loop.
    useEffect(() => {
      targetsRef.current = { thinking, dormant: mode === "dormant" };
      ringKindRef.current = ringKind;
      lightRef.current = isLight ? 1 : 0;
      const ctl = controlRef.current;
      if (!ctl) return;
      if (reducedRef.current) {
        ctl.staticDraw();
      } else {
        ctl.nudge();
      }
    }, [mode, thinking, ringKind, isLight]);

    useImperativeHandle(
      ref,
      () => ({
        setPress(down: boolean) {
          simRef.current?.setPress(down);
          controlRef.current?.nudge();
        },
        setPointer(active: boolean, x: number, y: number) {
          simRef.current?.setHover(active, x, y);
          controlRef.current?.nudge();
        },
        fireCue(cue: OrbCue) {
          if (reducedRef.current) return;
          const sim = simRef.current;
          if (!sim) return;
          if (cue === "pulse") sim.triggerSuccess();
          else if (cue === "tilt") sim.triggerTilt();
          else sim.triggerShockwave();
          controlRef.current?.nudge();
        },
      }),
      []
    );

    if (failed) {
      return <>{fallback}</>;
    }

    return (
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        width={CANVAS_CSS_PX * MAX_DPR}
        height={CANVAS_CSS_PX * MAX_DPR}
        className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        style={{ width: CANVAS_CSS_PX, height: CANVAS_CSS_PX }}
      />
    );
  }
);
