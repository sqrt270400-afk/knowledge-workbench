import { createContext, type DependencyList, type RefObject, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { useGSAP } from "@gsap/react";
import { gsap } from "gsap";
import { CustomEase } from "gsap/CustomEase";
import { Flip } from "gsap/Flip";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(useGSAP, Flip, ScrollTrigger, CustomEase);

CustomEase.create("zhixuOut", "M0,0 C0.16,1 0.3,1 1,1");
CustomEase.create("zhixuSmooth", "M0,0 C0.38,0 0.22,1 1,1");
CustomEase.create("zhixuSpring", "M0,0 C0.2,1.12 0.34,1 1,1");

export const MOTION_EASE = {
  out: "zhixuOut",
  smooth: "zhixuSmooth",
  spring: "zhixuSpring",
} as const;

export { CustomEase, Flip, gsap, ScrollTrigger, useGSAP };
export const MotionPreference = createContext(false);

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

function subscribeToMotion(listener: () => void) {
  const preference = window.matchMedia(reducedMotionQuery);
  preference.addEventListener("change", listener);
  return () => preference.removeEventListener("change", listener);
}

function systemReducesMotion() {
  return window.matchMedia(reducedMotionQuery).matches;
}

export function useReducedMotion(appPreference: boolean) {
  const systemPreference = useSyncExternalStore(subscribeToMotion, systemReducesMotion, () => false);
  return appPreference || systemPreference;
}

type StaggerOptions = {
  y?: number;
  x?: number;
  scale?: number;
  opacity?: number;
  duration?: number;
  stagger?: number;
  delay?: number;
  ease?: string;
};

/**
 * Staggered entrance animation for matching descendants inside `scope`.
 * Automatically clears inline styles on completion and skips cleanly under reduced motion.
 */
export function useStaggerReveal(
  scope: RefObject<HTMLElement | null>,
  selector: string,
  dependencies: DependencyList = [],
  options: StaggerOptions = {},
) {
  const reduced = useContext(MotionPreference);
  const {
    y = 10,
    x = 0,
    scale = 1,
    opacity = 0,
    duration = 0.36,
    stagger = 0.04,
    delay = 0,
    ease = MOTION_EASE.out,
  } = options;

  useGSAP(() => {
    if (reduced || !scope.current) return;
    const targets = scope.current.querySelectorAll(selector);
    if (!targets.length) return;
    gsap.from(targets, {
      y,
      x,
      scale,
      opacity,
      duration,
      stagger: Math.min(stagger, 0.28 / Math.max(1, targets.length)),
      delay,
      ease,
      clearProps: "transform,opacity",
    });
  }, { scope, dependencies: [reduced, selector, ...dependencies], revertOnUpdate: true });
}

/**
 * Smooth numeric count-up animation for KPI metrics (skips immediately under reduced motion).
 */
export function useCountUp(ref: RefObject<HTMLElement | null>, value: number | null, reduced?: boolean) {
  const ctxReduced = useContext(MotionPreference);
  const minimal = Boolean(reduced || ctxReduced);
  const previous = useRef<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (value === null || Number.isNaN(value)) {
      el.textContent = "—";
      previous.current = null;
      return;
    }
    if (minimal || previous.current === value) {
      el.textContent = String(value);
      previous.current = value;
      return;
    }
    const start = previous.current ?? Math.max(0, Math.floor(value * 0.35));
    const state = { current: start };
    const tween = gsap.to(state, {
      current: value,
      duration: 0.52,
      ease: MOTION_EASE.out,
      onUpdate: () => {
        el.textContent = String(Math.round(state.current));
      },
      onComplete: () => {
        el.textContent = String(value);
      },
    });
    previous.current = value;
    return () => { tween.kill(); };
  }, [minimal, ref, value]);
}

/**
 * Scroll-triggered subtle reveal bound to the workbench `.main` scroll container.
 */
export function useScrollReveal(
  scope: RefObject<HTMLElement | null>,
  selector: string,
  dependencies: DependencyList = [],
) {
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !scope.current) return;
    const scroller = scope.current.closest<HTMLElement>(".main");
    if (!scroller) return;
    const targets = Array.from(scope.current.querySelectorAll<HTMLElement>(selector));
    if (!targets.length) return;
    for (const target of targets) {
      const rect = target.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      if (rect.top <= scrollerRect.bottom - 24) continue;
      gsap.from(target, {
        y: 14,
        opacity: 0,
        duration: 0.42,
        ease: MOTION_EASE.out,
        clearProps: "transform,opacity",
        scrollTrigger: {
          trigger: target,
          scroller,
          start: "top 92%",
          once: true,
        },
      });
    }
  }, { scope, dependencies: [reduced, selector, ...dependencies], revertOnUpdate: true });
}
